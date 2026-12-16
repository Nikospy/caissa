import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dlopen, FFIType, suffix } from "bun:ffi";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { runProcess } from "./runtime.ts";
import { caissaHome, covers, defaultTimeouts, isSecretEnvPath, portable, timeoutMs } from "./shared.ts";
import { removeTemporary, temporaryDirectory } from "./temporary.ts";

export type GitBase = { baseSha: string; baseBranch: string; sourceStatus: string };
export type GitWorkspace = GitBase & { id: string; branch: string; path: string; startSha: string };
export type SetupReport = {
  temperature: "warm" | "cold";
  method: "clone-cow" | "clone-copy" | "clone-install" | "install" | "none";
  durationMs: number;
  status: "ready" | "blocked";
  exit: number | null;
  nested?: { path: string; method: "clone-cow" | "clone-copy" }[];
};
export type CatchupResult = { sha: string; tree: string; expectedHead: string; resolved?: string[]; regenerated?: string[] };
// Regenerates generated files on a snapshot of the merge: path → new content, or undefined when it fails.
export type Regenerate = (snapshot: string, paths: string[]) => Promise<Record<string, string> | undefined>;
export type LandResult = { status: "landed"; sha: string } | { status: "target-moved"; head: string };
export type WorkspaceHead = { sha: string; tree: string; clean: boolean };
export type MergeOptions = { recover?: boolean };

const hash = /^[0-9a-f]{40}$/;
const jobId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const evidenceLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function gitBin(): string | undefined {
  return Bun.which("git", { PATH: process.env.PATH ?? "" }) ?? undefined;
}
function requireGit(): string {
  const bin = gitBin();
  if (!bin) throw new Error("git is required but is not on PATH.");
  return bin;
}
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["PATH", "HOME", "LANG", "TMPDIR", "USER", "LOGNAME"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
// landSession is set only while this process holds land.lock. The shell writes its PID
// before exec so a kill after Git returns, before spawnSync returns, is still attributable.
const landSession = new AsyncLocalStorage<{ fd: number; lockPath: string }>();
function noteLand(line: string): void {
  const session = landSession.getStore();
  if (!session) return;
  writeSync(session.fd, line.endsWith("\n") ? line : `${line}\n`);
  fsyncSync(session.fd);
}
function runGit(cwd: string, args: string[], allowFail = false): { code: number; stdout: string; stderr: string } {
  const session = landSession.getStore();
  let result;
  if (session) {
    noteLand("spawn-pending");
    result = Bun.spawnSync(["/bin/sh", "-c", 'printf "child-started %s\\n" "$$" >> "$1" || exit 126; shift; exec "$@"', "caissa-git", session.lockPath, requireGit(), ...args], { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    noteLand(`child-finished ${result.pid && result.pid > 0 ? result.pid : "unknown"}`);
  } else {
    result = Bun.spawnSync([requireGit(), ...args], { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  }
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  if (!allowFail && result.exitCode !== 0) throw new Error(`git ${args.filter((arg) => !arg.startsWith("-")).slice(0, 2).join(" ") || "command"} failed: ${stderr.trim() || stdout.trim() || `exit ${result.exitCode}`}`);
  return { code: result.exitCode ?? 1, stdout, stderr };
}
function assertHash(value: string, label: string): void {
  if (!hash.test(value)) throw new Error(`Expected a full Git hash for ${label}.`);
}
function assertId(id: string): void {
  if (!jobId.test(id)) throw new Error("Job id cannot be used as a git branch name.");
}
function isEnvPath(path: string): boolean {
  return portable(path.split("/").pop() ?? path).startsWith(".env");
}
function treePaths(cwd: string, sha: string): string[] {
  return runGit(cwd, ["ls-tree", "-r", "--name-only", "-z", sha]).stdout.split("\0").filter(Boolean);
}
function trackedSecret(cwd: string, sha: string): string | undefined {
  return treePaths(cwd, sha).find(isSecretEnvPath);
}
type StatusEntry = { code: string; path: string; orig?: string };
function parseStatus(raw: string): StatusEntry[] {
  const parts = raw.split("\0");
  if (parts.at(-1) === "") parts.pop();
  const entries: StatusEntry[] = [];
  for (let index = 0; index < parts.length;) {
    const header = parts[index++]!;
    const code = header.slice(0, 2);
    const path = header.slice(3);
    if ((code.startsWith("R") || code.startsWith("C")) && index < parts.length) entries.push({ code, orig: path, path: parts[index++]! });
    else entries.push({ code, path });
  }
  return entries;
}
function statusEntries(cwd: string, ignored = false): StatusEntry[] {
  const args = ["-c", "status.renames=false", "-c", "diff.renames=false", "status", "--porcelain=v1", "--untracked-files=all", "-z"];
  if (ignored) args.push("--ignored");
  return parseStatus(runGit(cwd, args).stdout);
}
function sourceStatus(project: string): string {
  return statusEntries(project)
    .map((entry) => entry.orig ? `${entry.code} ${entry.orig} -> ${entry.path}` : `${entry.code} ${entry.path}`)
    .sort()
    .join("\n");
}
function copyEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  return env;
}

function gitCommonDir(project: string): string {
  const common = runGit(project, ["rev-parse", "--git-common-dir"]).stdout.trim();
  return realpathSync(resolve(project, common));
}
function resolvedCaissaWt(): string {
  const home = caissaHome();
  mkdirSync(home, { recursive: true });
  const base = join(realpathSync(home), "wt");
  mkdirSync(base, { recursive: true });
  return realpathSync(base);
}
function worktreeRoot(project: string): string {
  const repository = createHash("sha256").update(gitCommonDir(project)).digest("hex").slice(0, 12);
  return join(resolvedCaissaWt(), repository);
}
function assertJobLocation(root: string, path: string): void {
  if (!covers(worktreeRoot(root), path)) throw new Error("Workspace must stay under the repository's ~/.caissa/wt namespace.");
  if (path.split("/").includes(".git") || covers(root, path) || covers(path, root)) throw new Error("Workspace must stay outside the player repository and .git.");
}
function allocateWorktree(project: string, id: string, leaf: string): string {
  assertId(id);
  if (leaf !== "integration") assertTaskId(leaf);
  const parent = join(worktreeRoot(project), id);
  mkdirSync(parent, { recursive: true });
  const path = join(parent, leaf);
  if (existsSync(path)) throw new Error(`Workspace path already exists: ${path}`);
  mkdirSync(path);
  const resolved = realpathSync(path);
  assertJobLocation(realpathSync(project), resolved);
  return resolved;
}
function allocateCheckout(project: string, id?: string): string {
  if (id !== undefined) assertId(id);
  const parent = join(worktreeRoot(project), id ?? "_checkouts", "checkouts");
  mkdirSync(parent, { recursive: true });
  const path = realpathSync(mkdtempSync(join(realpathSync(parent), "co-")));
  assertJobLocation(realpathSync(project), path);
  return path;
}

function missingGitBase(project: string): Error {
  const quoted = `'${project.replaceAll("'", "'\\''")}'`;
  return new Error(`Caissa wymaga repozytorium Git z co najmniej jednym commitem. Uruchom poniższą komendę, a potem ponów consider/deliver:\ncd ${quoted} && git init && printf '\\n.env*\\n!.env.example\\n' >> .gitignore && git add -A && git commit -m base`);
}

function repositoryHead(project: string): string {
  const root = realpathSync(project);
  if (!gitBin() && !existsSync(join(root, ".git"))) throw missingGitBase(root);
  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"], true);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") throw missingGitBase(root);
  const toplevel = realpathSync(runGit(root, ["rev-parse", "--show-toplevel"]).stdout.trim());
  if (toplevel !== root) throw new Error("Git jobs require the repository root, not a subdirectory.");
  const head = runGit(root, ["rev-parse", "--verify", "HEAD^{commit}"], true);
  if (head.code !== 0) throw missingGitBase(root);
  const sha = head.stdout.trim();
  assertHash(sha, "HEAD");
  return sha;
}

// One job namespace per repository, including linked worktrees. Validate before
// callers can preflight a model or create any job state.
export function jobStateRoot(project: string): string {
  repositoryHead(project);
  return join(gitCommonDir(project), "caissa");
}

// Q1b: without an identity (fresh Linux, git clone, no ~/.gitconfig) worker and pawn commits failed with exit 128; the fallback lost the
// worker's subjects and the maps (pomiar.ts: 6 bad of 3). Only when git cannot build an identity, and only the missing values.
// GIT_CONFIG_COUNT beats config files, so the check runs with the worker's own env; -c and GIT_AUTHOR_* still beat it.
export function workerEnv(cwd?: string): NodeJS.ProcessEnv {
  const env = copyEnv(process.env);
  env.GIT_TERMINAL_PROMPT = "0";
  if (!cwd) return env;
  const git = (...args: string[]) => Bun.spawnSync([requireGit(), "-C", cwd, ...args], { env, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  if (git("var", "GIT_COMMITTER_IDENT")) return env;
  for (const [key, value] of [["user.name", "Caissa"], ["user.email", "caissa@localhost"]] as const) {
    if (git("config", "--get", key)) continue;
    const n = Number(env.GIT_CONFIG_COUNT) || 0;
    Object.assign(env, { [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value, GIT_CONFIG_COUNT: String(n + 1) });
  }
  return env;
}

export function inspectGit(project: string, id?: string): GitBase {
  if (id !== undefined) assertId(id);
  if (!existsSync(project)) throw new Error("Project directory is missing.");
  const baseSha = repositoryHead(project);
  const branch = runGit(project, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
  if (branch.code !== 0) throw new Error("Detached HEAD; checkout the target branch before delivery.");
  const hit = trackedSecret(project, baseSha);
  if (hit) throw new Error(`Tracked environment file blocks workspace creation: ${hit}`);
  return { baseSha, baseBranch: branch.stdout.trim(), sourceStatus: sourceStatus(project) };
}

export function createWorkspace(project: string, id: string, base: GitBase): GitWorkspace {
  assertId(id);
  assertHash(base.baseSha, "baseSha");
  const root = realpathSync(project);
  // Target HEAD and branch may move after go. That blocks landing, not workspace creation.
  runGit(root, ["cat-file", "-e", `${base.baseSha}^{commit}`]);
  const path = allocateWorktree(root, id, "integration");
  const name = `caissa/${id}/integration`;
  try {
    runGit(root, ["worktree", "add", "-b", name, path, base.baseSha]);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  const startSha = runGit(path, ["rev-parse", "HEAD"]).stdout.trim();
  if (startSha !== base.baseSha) {
    runGit(root, ["worktree", "remove", path], true);
    throw new Error("New worktree is not at the recorded base commit.");
  }
  return { ...base, id, branch: name, path, startSha };
}
function registeredWorktrees(project: string): { path: string; branch?: string }[] {
  const raw = runGit(project, ["worktree", "list", "--porcelain"]).stdout;
  const rows: { path: string; branch?: string }[] = [];
  let path = "";
  let branch: string | undefined;
  const flush = () => {
    if (path) rows.push({ path, branch });
    path = "";
    branch = undefined;
  };
  for (const line of raw.split("\n")) {
    if (!line) { flush(); continue; }
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch ")) branch = line.slice("branch ".length);
    else if (line === "detached") branch = undefined;
  }
  flush();
  return rows;
}

// Files a job's own commits changed on its branches (tasks and integration) since they forked from the target; a caught-up integration shows only its own.
export function jobChanges(project: string, id: string, target: string): string[] {
  assertId(id); assertBranch(target);
  const refs = runGit(project, ["for-each-ref", "--format=%(refname)", `refs/heads/caissa/${id}/`]).stdout.split("\n").filter(Boolean);
  return [...new Set(refs.flatMap((ref) => runGit(project, ["-c", "diff.renames=false", "diff", "--name-only", "-z", `refs/heads/${target}...${ref}`]).stdout.split("\0").filter(Boolean)))].sort();
}

export function candidateDelta(project: string, from: string, to: string): string {
  assertHash(from, "delta start"); assertHash(to, "delta end");
  return runGit(project, ["diff", from, to]).stdout;
}

function emptyDirectories(path: string): string[] {
  if (!existsSync(path) || !lstatSync(path).isDirectory()) return [];
  const children = readdirSync(path).map((name) => join(path, name));
  const empty = children.flatMap(emptyDirectories);
  return children.every((child) => empty.includes(child)) ? [...empty, path] : empty;
}

// Normal prune deletes branches only after their tips land; complete --from may drop a clean unmerged worktree but keeps its branch.
// Resumable jobs, worker-phase jobs, WIP and foreign worktrees stay. `only` limits cleanup to one or more job IDs.
export function pruneJobs(project: string, dryRun: boolean, closed: (id: string) => boolean, only?: string | readonly string[], removeUnmergedWorktrees = false) {
  const root = realpathSync(project), owned = worktreeRoot(root);
  const current = runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true).stdout.trim();
  const trees = registeredWorktrees(root).filter((row) => existsSync(row.path)).map((row) => ({ ...row, path: realpathSync(row.path) }));
  const finished = (id: string) => {
    const state = join(jobStateRoot(root), id, "run.json");
    const run = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) as { phase?: string; targetBranch?: string } : undefined;
    return { run, done: !!run && run.phase !== "worker" && closed(id) };
  };
  const removed: string[] = [], worktrees: string[] = [], kept: { branch: string; reason: string }[] = [];
  const drop = (path: string) => { if (!dryRun) removeCheckout(path); worktrees.push(path); };
  const mine = (id: string) => !only || (Array.isArray(only) ? only.includes(id) : id === only);
  for (const line of runGit(root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/caissa/"]).stdout.split("\n").filter(Boolean)) {
    const [ref, sha] = line.split(" ") as [string, string];
    const branch = ref.slice("refs/heads/".length);
    if (!mine(branch.split("/")[1]!)) continue;
    const { run, done } = finished(branch.split("/")[1]!);
    const target = run?.targetBranch ?? current;
    const tree = trees.find((row) => row.branch === ref);
    const ownedTree = tree && covers(owned, tree.path);
    const wip = tree && done && ownedTree ? statusEntries(tree.path).filter((entry) => !isEnvPath(entry.path)).map((entry) => entry.path) : undefined;
    const inTarget = !!target && runGit(root, ["merge-base", "--is-ancestor", sha, `refs/heads/${target}`], true).code === 0;
    const reason = run && !done ? "job w toku albo do wznowienia" :
      wip?.length ? `WIP w ${tree!.path}: ${wip.slice(0, 3).join(", ")}` :
      tree && !ownedTree ? "worktree spoza ~/.caissa/wt" :
      !inTarget ? `nie ma w ${target || "celu"}` :
      tree && !wip ? (run ? "worktree spoza ~/.caissa/wt" : "worktree bez stanu joba") : undefined;
    if (reason) {
      if (removeUnmergedWorktrees && run && done && !inTarget && (!tree || ownedTree) && !wip?.length) {
        if (tree) drop(tree.path);
        kept.push({ branch, reason: `${reason}; ${tree ? "worktree removed" : "branch kept"}` });
      } else kept.push({ branch, reason });
      continue;
    }
    if (tree) drop(tree.path);
    if (!dryRun) runGit(root, ["update-ref", "-d", ref, sha]);
    removed.push(branch);
  }
  for (const row of trees) if (!row.branch && covers(owned, row.path) && row.path.split("/").at(-2) === "checkouts" && mine(row.path.slice(owned.length + 1).split("/")[0]!) && finished(row.path.slice(owned.length + 1).split("/")[0]!).done) drop(row.path);
  const directories = !only ? emptyDirectories(owned) :
    typeof only === "string" ? emptyDirectories(join(owned, only)) : only.flatMap((id) => emptyDirectories(join(owned, id)));
  if (!dryRun) for (const path of directories) rmdirSync(path);
  const remaining = kept.length ? `${dryRun ? "Zostanie" : "Zostało"} ${kept.length}: ${kept.map((row) => `${row.branch} (${row.reason})`).join("; ")}` : "Nic nie zostało: gałęzie caissa/* i ich worktree usunięte.";
  return { dryRun, removed, worktrees, kept, directories, remaining };
}

// Opt-in reuse after a crash between worktree add and run.json save. Does not create or delete.
// workspace-missing: means neither the branch ref nor a registered worktree exists; any other error must not create.
export function recoverWorkspace(project: string, id: string, base: GitBase, taskId?: string): GitWorkspace {
  assertId(id);
  if (taskId !== undefined) assertTaskId(taskId);
  assertHash(base.baseSha, "baseSha");
  const root = realpathSync(project);
  const branch = taskId ? `caissa/${id}/${taskId}` : `caissa/${id}/integration`;
  assertBranch(branch);
  const refName = `refs/heads/${branch}`;
  runGit(root, ["cat-file", "-e", `${base.baseSha}^{commit}`]);
  const matches = registeredWorktrees(root).filter((row) => row.branch === refName);
  const ref = runGit(root, ["rev-parse", "--verify", "--end-of-options", refName], true);
  if (matches.length === 0 && ref.code !== 0) throw new Error(`workspace-missing: ${branch}`);
  if (matches.length !== 1) throw new Error(matches.length === 0 ? `Branch ${branch} exists without a registered worktree.` : `Ambiguous worktrees for ${branch}.`);
  const path = realpathSync(matches[0]!.path);
  if (!existsSync(path)) throw new Error(`Registered worktree for ${branch} is missing on disk.`);
  if (path === root || covers(path, root) || (covers(root, path) && !covers(gitCommonDir(root), path))) throw new Error("Workspace must be created outside the project.");
  const checked = runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
  if (checked.code !== 0 || checked.stdout.trim() !== branch) throw new Error(`Worktree for ${branch} is not checked out on that branch.`);
  const head = runGit(path, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (head !== base.baseSha) throw new Error(`Registered worktree for ${branch} is not at the recorded base ${base.baseSha}.`);
  if (ref.code !== 0 || ref.stdout.trim() !== base.baseSha) throw new Error(`Branch ${branch} is not at the recorded base ${base.baseSha}.`);
  if (runGit(path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0) throw new Error(`Workspace ${branch} has a merge in progress.`);
  committedSource(path);
  return { ...base, id, branch, path, startSha: base.baseSha };
}
function assertTaskId(id: string): void {
  if (id === "integration") throw new Error("Task id integration is reserved for the Git integration branch.");
  if (id === "checkouts") throw new Error("Task id checkouts is reserved for detached checkouts.");
  if (!jobId.test(id)) throw new Error("Task id cannot be used as a git branch name.");
}
function destinationTask(git: GitWorkspace): string {
  const prefix = `caissa/${git.id}/`;
  const task = git.branch.startsWith(prefix) ? git.branch.slice(prefix.length) : "";
  return task && !task.includes("/") ? task : git.branch;
}

// Each task starts at the job base; correction rounds reuse its existing workspace.
export function createTaskWorkspace(project: string, integration: GitWorkspace, taskId: string): GitWorkspace {
  assertId(integration.id);
  assertTaskId(taskId);
  const root = realpathSync(project);
  const name = `caissa/${integration.id}/${taskId}`;
  const path = allocateWorktree(root, integration.id, taskId);
  try {
    runGit(root, ["worktree", "add", "-b", name, path, integration.baseSha]);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  const git = { ...integration, branch: name, path, startSha: integration.baseSha };
  return git;
}

function containsCommit(cwd: string, ancestor: string, descendant: string): boolean {
  return ancestor === descendant || runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], true).code === 0;
}

export function commitContains(cwd: string, ancestor: string, descendant: string): boolean {
  assertHash(ancestor, "ancestor");
  assertHash(descendant, "descendant");
  return containsCommit(cwd, ancestor, descendant);
}
function snapshotForMerge(git: GitWorkspace): { sha: string; tree: string } {
  const sha = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  return { sha, tree: runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim() };
}

// Git merges immutable recorded SHAs; already-contained sources are no-ops.
export function mergeTaskCommits(git: GitWorkspace, sources: { id: string; commit: string }[], options?: MergeOptions): { sha: string; tree: string } {
  const current = snapshotForMerge(git);
  if (!sources.length) return current;
  const mergedIds: string[] = [];
  for (const source of sources) {
    const before = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
    if (options?.recover && containsCommit(git.path, source.commit, before)) {
      mergedIds.push(source.id);
      continue;
    }
    const merged = runGit(git.path, [...controllerArgs(["-c", "merge.ff=true"]), "merge", "--no-edit", ...commitMessageArgs(git, `scal ${source.id}`), "--end-of-options", source.commit], true);
    if (merged.code !== 0) {
      const paths = unmergedPaths(git.path);
      const merging = runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0;
      if (!merging && !paths.length) {
        const head = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
        if (head !== before) throw new Error(`git merge failed and moved workspace HEAD on ${git.branch}: ${merged.stderr.trim() || merged.stdout.trim()}`);
        throw new Error(`git merge failed on ${git.branch}: ${merged.stderr.trim() || merged.stdout.trim()}`);
      }
      const aborted = runGit(git.path, ["merge", "--abort"], true);
      const still = runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0;
      const head = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
      const abortFailed = aborted.code !== 0 || still || head !== before;
      throw new Error(`merge-conflict: ${paths.join(", ")}; destination ${destinationTask(git)} (${git.branch}); incoming ${source.id}; merged ${mergedIds.join(", ")}${abortFailed ? "; abort failed" : ""}`);
    }
    mergedIds.push(source.id);
  }
  const sha = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  const tree = runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim();
  return { sha, tree };
}

export function workspaceHead(git: GitWorkspace): WorkspaceHead {
  if (runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0) throw new Error(`Workspace ${git.branch} has a merge in progress.`);
  const sha = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  assertHash(sha, "HEAD");
  const tree = runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim();
  assertHash(tree, "tree");
  const clean = statusEntries(git.path).every((entry) => entry.code === "??" || entry.code === "!!" || isEnvPath(entry.path));
  return { sha, tree, clean };
}

// Undefined keeps dirty WIP for another worker pass. A clean commit ahead of start is ready for captureCandidate.
export function committedTaskResult(git: GitWorkspace): { sha: string; tree: string } | undefined {
  const head = workspaceHead(git);
  if (!head.clean || head.sha === git.startSha) return undefined;
  return { sha: head.sha, tree: head.tree };
}

// Everything a task changed since its start: commits, tracked edits and untracked files, without .env* copies from setup.
export function taskChanges(git: GitWorkspace): string[] {
  const untracked = runGit(git.path, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0")
    .filter((path) => path && !path.split("/").some((part) => part.toLowerCase().startsWith(".env")));
  return [...new Set([...nameStatus(git.path, git.startSha).map((row) => row.path), ...untracked])];
}
// What captureCandidate would take: commits and tracked edits since the start, untracked files inside the task outputs.
export function workerLeftChanges(git: GitWorkspace, outputs: string[]): boolean {
  const scope = outputs.map(outputPath);
  return nameStatus(git.path, git.startSha).some((row) => !isSecretEnvPath(row.path)) || runGit(git.path, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0")
    .some((path) => path && allowed(path, scope) && !isSecretEnvPath(path) && !isMetadataPath(path));
}
// Docs task handed back to the worker: back to its start; removeUntracked keeps the .env* copies setup made.
export function resetTask(git: GitWorkspace, evidence: string): void {
  runGit(git.path, ["reset", "--hard", git.startSha]);
  removeUntracked(git, evidence);
}

function commitsSince(cwd: string, start: string): string[] {
  const rest = runGit(cwd, ["rev-list", "--reverse", `${start}..HEAD`]).stdout.split("\n").filter(Boolean);
  return [start, ...rest];
}
function assertNoEnvHistory(cwd: string, start: string): void {
  for (const sha of commitsSince(cwd, start)) {
    const hit = trackedSecret(cwd, sha);
    if (hit) throw new Error(`Environment file is in commit history: ${hit}`);
  }
}
function assertNoSecretRange(cwd: string, from: string, to: string): void {
  const tip = trackedSecret(cwd, to);
  if (tip) throw new Error(`Environment file is in commit history: ${tip}`);
  const side = runGit(cwd, ["rev-list", `${from}..${to}`], true);
  if (side.code !== 0) return;
  for (const sha of side.stdout.split("\n").filter(Boolean)) {
    if (sha === to) continue;
    const hit = trackedSecret(cwd, sha);
    if (hit) throw new Error(`Environment file is in commit history: ${hit}`);
  }
}
function assertNoEnvIndex(cwd: string): void {
  const hit = runGit(cwd, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean).find(isSecretEnvPath);
  if (hit) throw new Error(`Staged environment file in the index: ${hit}`);
}
function outputPath(value: string): string {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid output path: ${value}`);
  }
  return value;
}
function allowed(path: string, outputs: string[]): boolean {
  return outputs.some((output) => covers(output, path));
}
function nameStatus(cwd: string, from: string, to?: string, cached = false): { status: string; path: string }[] {
  const args = ["diff", "--name-status", "--no-renames", "-z"];
  if (cached) args.push("--cached");
  args.push(from);
  if (to) args.push(to);
  const parts = runGit(cwd, args).stdout.split("\0");
  if (parts.at(-1) === "") parts.pop();
  const rows: { status: string; path: string }[] = [];
  for (let index = 0; index < parts.length; index += 2) rows.push({ status: parts[index]!, path: parts[index + 1]! });
  return rows;
}
function stage(cwd: string, paths: string[]): void {
  for (let index = 0; index < paths.length; index += 100) runGit(cwd, ["add", "--", ...paths.slice(index, index + 100)]);
}
function isMetadataPath(path: string): boolean {
  return path.split("/").some((part) => portable(part) === ".git");
}
function linkTextEscapes(root: string, fromDir: string, target: string): boolean {
  if (!target || target.includes("\0") || isAbsolute(target)) return true;
  if (target.split("/").some((part) => portable(part) === ".git")) return true;
  const normalized = normalize(resolve(root, fromDir, target));
  return normalized !== root && !covers(root, normalized);
}
function pathEscapes(cwd: string, rel: string): boolean {
  const root = realpathSync(cwd);
  let current = root;
  let fromDir = "";
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === "..") return true;
    current = join(current, part);
    let info;
    try { info = lstatSync(current); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
    if (info.isSymbolicLink()) {
      if (linkTextEscapes(root, fromDir, readlinkSync(current))) return true;
      try {
        const real = realpathSync(current);
        if ((real !== root && !covers(root, real)) || isMetadataPath(real)) return true;
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    fromDir = fromDir ? `${fromDir}/${part}` : part;
  }
  return false;
}
function indexLinkEscapes(cwd: string, path: string): boolean {
  const listed = runGit(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path], true);
  if (listed.code !== 0 || !listed.stdout) return false;
  const root = realpathSync(cwd);
  const fromDir = dirname(path);
  for (const record of listed.stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, object] = record.slice(0, tab).split(" ");
    if (mode !== "120000" || !object) continue;
    if (linkTextEscapes(root, fromDir === "." ? "" : fromDir, runGit(cwd, ["cat-file", "blob", object]).stdout)) return true;
  }
  return false;
}
function treeLinkTarget(cwd: string, sha: string, path: string): string | undefined {
  const listed = runGit(cwd, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", path], true);
  if (listed.code !== 0 || !listed.stdout) return undefined;
  const record = listed.stdout.split("\0").find(Boolean);
  if (!record) return undefined;
  const tab = record.indexOf("\t");
  if (tab < 0) return undefined;
  const [mode, , object] = record.slice(0, tab).split(" ");
  if (mode !== "120000" || !object) return undefined;
  return runGit(cwd, ["cat-file", "blob", object]).stdout;
}
function assertCaptureBoundary(cwd: string, path: string): void {
  if (isMetadataPath(path)) throw new Error(`Refusing coordination or Git metadata path: ${path}`);
  if (pathEscapes(cwd, path) || indexLinkEscapes(cwd, path)) throw new Error(`Symlink escapes the workspace: ${path}`);
}
function assertNoEscapingHistory(cwd: string, start: string): void {
  const side = runGit(cwd, ["rev-list", `${start}..HEAD`], true);
  if (side.code !== 0) return;
  const root = realpathSync(cwd);
  for (const sha of side.stdout.split("\n").filter(Boolean)) {
    for (const row of nameStatus(cwd, start, sha)) {
      if (isMetadataPath(row.path)) throw new Error(`Refusing coordination or Git metadata path: ${row.path}`);
      const target = treeLinkTarget(cwd, sha, row.path);
      if (target !== undefined && linkTextEscapes(root, dirname(row.path) === "." ? "" : dirname(row.path), target)) {
        throw new Error(`Symlink escapes the workspace: ${row.path}`);
      }
    }
  }
}

// Tracked edits outside outputs are committed and returned in outOfScope.
// Untracked paths outside outputs stay unstaged. Adopted target content that
// still matches the candidate tip is not a worker extra. Environment files,
// Git metadata, coordination paths, and symlinks that leave the workspace still fail.
// An existing worker commit is not amended; description labels only a commit created here.
// Subject "<job>/<task>: <text>", cut at a word with "…": F-02 app-shell-and-design-tokens left 4 identical merges and titles cut mid-word.
export function commitSubject(prefix: string, text: string, limit = 72): string {
  const line = `${prefix}: ${text.split("\n")[0]!.trim()}`;
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit - 1), space = cut.lastIndexOf(" ");
  return (space > prefix.length + 1 ? cut.slice(0, space) : cut).trimEnd() + "…";
}
function commitMessageArgs(git: GitWorkspace, text: string): string[] {
  return ["-m", commitSubject(`${git.id}/${destinationTask(git)}`, text), "-m", git.id];
}
export function outOfScopePaths(project: string, from: string, to: string, outputs: string[], adopted?: string): string[] {
  assertHash(from, "out of scope start");
  assertHash(to, "out of scope end");
  if (adopted) assertHash(adopted, "adopted target");
  const scope = outputs.map(outputPath);
  const extra = nameStatus(project, from, to).map((row) => row.path).filter((path) => {
    if (allowed(path, scope)) return false;
    if (!adopted) return true;
    const incoming = runGit(project, ["rev-parse", "-q", "--verify", `${to}:${path}`], true);
    const target = runGit(project, ["rev-parse", "-q", "--verify", `${adopted}:${path}`], true);
    return incoming.code !== target.code || incoming.stdout !== target.stdout;
  });
  return extra.sort();
}
// Untracked files inside outputs stay for captureCandidate to commit; the list goes to evidence and the arbiter.
export function removeUntracked(git: GitWorkspace, evidence: string, outputs: string[] = []): string[] {
  const scope = outputs.map(outputPath);
  const committed = runGit(git.path, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0")
    .filter((path) => path && !path.endsWith("/") && allowed(path, scope) && !isSecretEnvPath(path) && !isMetadataPath(path) && !pathEscapes(git.path, path));
  const keep = new Set(committed);
  const removed: string[] = [];
  const clean = (relative: string) => {
    if (keep.has(relative) || relative.split("/").some(part => part.toLowerCase().startsWith(".env"))) return;
    const path = join(git.path, relative);
    const info = lstatSync(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const name of readdirSync(path)) clean(`${relative.replace(/\/$/, "")}/${name}`);
      if (readdirSync(path).length) return;
    }
    rmSync(path, { recursive: true, force: true });
    removed.push(relative);
  };
  const paths = runGit(git.path, ["ls-files", "--others", "--exclude-standard", "--directory", "-z"]).stdout.split("\0").filter(Boolean);
  for (const path of paths) clean(path);
  writeFileSync(evidence, JSON.stringify({ removed, committed }, null, 2) + "\n");
  return committed;
}
export function captureCandidate(git: GitWorkspace, outputs: string[], description = "wynik zadania", adopted?: string): { sha: string; tree: string; outOfScope: string[] } {
  const scope = outputs.map(outputPath);
  const unresolved = unmergedPaths(git.path);
  if (unresolved.length) throw new Error(`Unmerged paths remain: ${unresolved.join(", ")}`);
  assertNoEnvHistory(git.path, git.startSha);
  assertNoEnvIndex(git.path);
  assertNoEscapingHistory(git.path, git.startSha);
  const entries = statusEntries(git.path);
  const untracked = entries.filter((entry) => entry.code === "??").map((entry) => entry.path);
  const tracked = new Set<string>([
    ...nameStatus(git.path, git.startSha).map((row) => row.path),
    ...nameStatus(git.path, git.startSha, undefined, true).map((row) => row.path),
  ]);
  for (const entry of entries) {
    if (entry.code === "??" || entry.code === "!!" || entry.code.includes("U")) continue;
    tracked.add(entry.path);
    if (entry.orig) tracked.add(entry.orig);
  }
  for (const path of tracked) {
    if (isSecretEnvPath(path)) throw new Error(`Environment file changed in the candidate: ${path}`);
    assertCaptureBoundary(git.path, path);
  }
  for (const path of untracked) {
    if (isSecretEnvPath(path) || !allowed(path, scope)) continue;
    assertCaptureBoundary(git.path, path);
  }
  const toStage = entries
    .filter((entry) => !entry.code.includes("U") && (entry.code === "??" || entry.code[1] !== " ") && !(entry.code === "??" && !allowed(entry.path, scope)))
    .flatMap((entry) => [entry.path, entry.orig])
    .filter((path): path is string => !!path && !isSecretEnvPath(path));
  stage(git.path, [...new Set(toStage)]);
  if (runGit(git.path, ["diff", "--cached", "--quiet"], true).code !== 0 || currentMergeHead(git.path)) {
    const message = commitMessageArgs(git, description);
    runGit(git.path, ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", ...message]);
  }
  assertNoEscapingHistory(git.path, git.startSha);
  for (const row of nameStatus(git.path, git.startSha, "HEAD")) {
    if (isSecretEnvPath(row.path)) throw new Error(`Environment file is in the candidate commit: ${row.path}`);
    assertCaptureBoundary(git.path, row.path);
  }
  const leftover = statusEntries(git.path).filter((entry) => !isSecretEnvPath(entry.path) && entry.code !== "!!" && !(entry.code === "??" && !allowed(entry.path, scope)));
  if (leftover.length) throw new Error(`Uncommitted source remains: ${leftover[0]!.path}`);
  const sha = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  const tree = runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim();
  return { sha, tree, outOfScope: outOfScopePaths(git.path, git.startSha, sha, outputs, adopted) };
}

const branchName = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|@)$/;
function assertBranch(branch: string): void {
  const parts = branch.split("/");
  if (!branch || branch.startsWith("-") || branch.includes("..") || branch.includes("@{") || branch.endsWith("/") || parts.some((part) => !branchName.test(part) || part.endsWith(".lock"))) {
    throw new Error(`Unsafe branch name: ${branch}`);
  }
}
export function targetHead(project: string, branch: string): string {
  assertBranch(branch);
  const sha = runGit(project, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`]).stdout.trim();
  assertHash(sha, branch);
  return sha;
}
function requireTargetBranch(project: string, expected: string): void {
  const branch = runGit(project, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
  const name = branch.code === 0 ? branch.stdout.trim() : "";
  if (name !== expected) throw new Error(`target-branch: ${name || "detached"}`);
}
export function unmergedPaths(cwd: string): string[] {
  const listed = runGit(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"], true);
  return [...new Set((listed.code === 0 ? listed.stdout : "").split("\0").filter(Boolean))].sort();
}
function controllerArgs(extra: string[]): string[] {
  return ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "rerere.enabled=false", ...extra];
}
function committedSource(cwd: string): void {
  const leftover = statusEntries(cwd).filter((entry) => !isEnvPath(entry.path) && entry.code !== "!!");
  if (leftover.length) throw new Error(`Uncommitted source remains: ${leftover[0]!.path}`);
}
// A Markdown conflict whose hunks keep their size and change each line on one side only, e.g. adjacent rows of a roadmap table:
// the slice's archive task marks its row done while the king's plan commits change the next rows; or pure insertions at one spot.
// Anything else, CRLF included, goes to the repair worker.
// Why: S-22 useful-numbers (client-app, 2026-10-27): two repair rounds of ~17 min on context/foundation/roadmap.md.
function lineMerge(cwd: string, path: string): string | undefined {
  if (!path.toLowerCase().endsWith(".md")) return;
  const temporary = temporaryDirectory("caissa-merge-");
  try {
    const files = ["ours", "base", "theirs"].map((name, index) => {
      const shown = runGit(cwd, ["show", `:${[2, 1, 3][index]}:${path}`], true);
      if (shown.code !== 0) return;
      writeFileSync(join(temporary, name), shown.stdout);
      return join(temporary, name);
    });
    if (files.some((file) => !file)) return;
    const merged = runGit(cwd, ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", ...(files as string[])], true);
    if (merged.code < 0 || merged.code > 127 || merged.stdout.includes("\r")) return; // CRLF markers would not match below.
    const lines = merged.stdout.split("\n"), out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== "<<<<<<< ours") { out.push(lines[i]!); continue; }
      const block = (end: string) => { const taken: string[] = []; while (++i < lines.length && lines[i] !== end) taken.push(lines[i]!); return taken; };
      const ours = block("||||||| base"), base = block("======="), theirs = block(">>>>>>> theirs");
      if (i >= lines.length) return;
      if (!base.length) { out.push(...ours, ...theirs); continue; } // Both sides only insert here (two `## Done` entries): keep both, the job's first.
      if (ours.length !== base.length || theirs.length !== base.length) return;
      for (let n = 0; n < base.length; n++) {
        if (ours[n] !== base[n] && theirs[n] !== base[n] && ours[n] !== theirs[n]) return;
        out.push(ours[n] === base[n] ? theirs[n]! : ours[n]!);
      }
    }
    const text = out.join("\n");
    return /^(<{7}|\|{7}|>{7})( |$)/m.test(text) ? undefined : text; // Never commit a conflict marker; the worker decides.
  } finally { removeTemporary(temporary); }
}

function changedPaths(cwd: string, from: string, to: string): string[] {
  const listed = runGit(cwd, ["diff", "--name-only", "--no-renames", "-z", from, to], true);
  if (listed.code !== 0) throw new Error(`git diff ${from}..${to} failed: ${listed.stderr.trim()}`);
  return listed.stdout.split("\0").filter(Boolean);
}
// Second target move after an evaluated catchup: true only when everything the target changed since the evaluated HEAD is Markdown
// and none of it is a path the candidate changed. Markdown cannot change what code checks run (a config or lockfile move would),
// so the PASS still describes what lands; anything else keeps the target-moved refusal.
// Why: oddzielenie-lokali-b (2026-12-03): the king committed only its journal context/foundation/zespol/dziennik.md during the arbiter run and a PASS was lost.
export function movedOnlyDisjointDocs(project: string, git: GitWorkspace, evaluatedHead: string, candidate: string): boolean {
  assertHash(evaluatedHead, "evaluated HEAD");
  assertHash(candidate, "candidate");
  const head = targetHead(project, git.baseBranch);
  if (head === evaluatedHead || !containsCommit(project, evaluatedHead, head)) return false;
  const moved = changedPaths(project, evaluatedHead, head);
  if (!moved.length || !moved.every((path) => path.toLowerCase().endsWith(".md"))) return false;
  const own = new Set(changedPaths(project, evaluatedHead, candidate));
  return !moved.some((path) => own.has(path));
}

export async function catchupTarget(project: string, git: GitWorkspace, generated: string[] = [], regenerate?: Regenerate): Promise<CatchupResult> {
  committedSource(git.path);
  const expectedHead = targetHead(project, git.baseBranch);
  if (runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0) throw new Error(`Workspace ${git.branch} has a merge in progress.`);
  const before = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  const message = commitMessageArgs(git, `dociągnij ${git.baseBranch}`);
  const merged = runGit(git.path, [...controllerArgs(["-c", "merge.ff=true"]), "merge", "--no-edit", ...message, expectedHead], true);
  let resolved: string[] | undefined, regenerated: string[] | undefined;
  if (merged.code !== 0) {
    const paths = unmergedPaths(git.path);
    const merging = runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0;
    // A generated file (e.g. database.types.ts) takes the target's version and is regenerated on the merged tree; a hand merge is meaningless.
    const regen = regenerate ? paths.filter((path) => generated.includes(path)) : [];
    const theirs = (path: string) => { const shown = runGit(git.path, ["show", `:3:${path}`], true); return shown.code === 0 ? shown.stdout : undefined; };
    let texts = merging && paths.length ? paths.map((path) => regen.includes(path) ? theirs(path) : lineMerge(git.path, path)) : [];
    if (texts.length && texts.every((text) => text !== undefined)) {
      paths.forEach((path, index) => writeFileSync(join(git.path, path), texts[index]!));
      runGit(git.path, ["add", "--", ...paths]);
      if (regen.length) {
        const tree = runGit(git.path, ["write-tree"]).stdout.trim();
        const snapshot = runGit(git.path, [...controllerArgs([]), "commit-tree", tree, "-p", "HEAD", "-p", "MERGE_HEAD", "-m", "caissa: regeneracja plików generowanych"]).stdout.trim();
        const files = await regenerate!(snapshot, regen);
        if (files && regen.every((path) => files[path] !== undefined)) {
          regen.forEach((path) => writeFileSync(join(git.path, path), files[path]!));
          runGit(git.path, ["add", "--", ...regen]);
          regenerated = regen;
        } else texts = [];
      }
    }
    if (texts.length && texts.every((text) => text !== undefined)) {
      runGit(git.path, [...controllerArgs([]), "commit", "--no-verify", ...message]);
      const byLine = paths.filter((path) => !regen.includes(path));
      if (byLine.length) resolved = byLine;
    } else if (merging || paths.length) {
      const aborted = runGit(git.path, ["merge", "--abort"], true);
      const still = runGit(git.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0;
      const head = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
      const abortFailed = aborted.code !== 0 || still || head !== before;
      throw new Error(`merge-conflict: ${paths.join(", ")}; target ${expectedHead}${abortFailed ? "; abort failed" : ""}`);
    }
    if (!resolved && !regenerated) {
      const head = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
      if (head !== before) throw new Error(`git merge failed and moved workspace HEAD: ${merged.stderr.trim() || merged.stdout.trim()}`);
      throw new Error(`git merge failed: ${merged.stderr.trim() || merged.stdout.trim()}`);
    }
  }
  const sha = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  assertHash(sha, "candidate");
  if (runGit(git.path, ["merge-base", "--is-ancestor", expectedHead, sha], true).code !== 0) {
    throw new Error(`Catchup candidate does not contain target HEAD ${expectedHead}.`);
  }
  const tree = runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim();
  assertHash(tree, "tree");
  return { sha, tree, expectedHead, ...(resolved ? { resolved } : {}), ...(regenerated ? { regenerated } : {}) };
}
export function currentMergeHead(cwd: string): string | undefined {
  const result = runGit(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true);
  if (result.code !== 0) return undefined;
  const sha = result.stdout.trim();
  return hash.test(sha) ? sha : undefined;
}

export function headCommit(cwd: string): string {
  const sha = runGit(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  assertHash(sha, "HEAD");
  return sha;
}

export function abortOpenMerge(git: GitWorkspace): void {
  const before = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  if (!currentMergeHead(git.path)) return;
  const aborted = runGit(git.path, ["merge", "--abort"], true);
  const head = runGit(git.path, ["rev-parse", "HEAD"]).stdout.trim();
  if (aborted.code !== 0 || currentMergeHead(git.path) || head !== before) throw new Error(`merge abort failed on ${git.branch}`);
}


export type OpenMerge = { status: "merged"; sha: string; tree: string } | { status: "conflict"; paths: string[] };

// An already-open merge of this exact commit is preserved, including conflict WIP. Cleanliness is checked only before starting a new merge.
export function mergeCommit(git: GitWorkspace, sha: string, leaveConflict = false): OpenMerge {
  assertHash(sha, "commit");
  const existing = currentMergeHead(git.path);
  if (existing) {
    if (existing !== sha) throw new Error(`Workspace ${git.branch} has a merge in progress.`);
    return { status: "conflict", paths: unmergedPaths(git.path) };
  }
  committedSource(git.path);
  const before = headCommit(git.path);
  if (containsCommit(git.path, sha, before)) {
    const tree = runGit(git.path, ["rev-parse", `${before}^{tree}`]).stdout.trim();
    return { status: "merged", sha: before, tree };
  }
  const merged = runGit(git.path, [...controllerArgs(["-c", "merge.ff=true"]), "merge", "--no-edit", sha], true);
  if (merged.code === 0) {
    const mergedSha = headCommit(git.path);
    const tree = runGit(git.path, ["rev-parse", `${mergedSha}^{tree}`]).stdout.trim();
    return { status: "merged", sha: mergedSha, tree };
  }
  const paths = unmergedPaths(git.path);
  if (currentMergeHead(git.path) !== sha) {
    const head = headCommit(git.path);
    if (head !== before) throw new Error(`git merge failed and moved workspace HEAD on ${git.branch}: ${merged.stderr.trim() || merged.stdout.trim()}`);
    throw new Error(`git merge failed on ${git.branch}: ${merged.stderr.trim() || merged.stdout.trim()}`);
  }
  if (!leaveConflict) {
    abortOpenMerge(git);
    return { status: "conflict", paths };
  }
  return { status: "conflict", paths };
}

export function openTargetMerge(git: GitWorkspace, target: string): OpenMerge {
  return mergeCommit(git, target, true);
}

// One merge of every missing tip. Conflict aborts back to the recorded HEAD; no side is chosen.
export function combineWorkerTips(git: GitWorkspace, tips: string[]): { sha: string; tree: string } | undefined {
  if (currentMergeHead(git.path)) return undefined;
  const head = headCommit(git.path);
  const missing = [...new Set(tips)].filter((sha) => hash.test(sha) && !containsCommit(git.path, sha, head));
  if (!missing.length) return { sha: head, tree: runGit(git.path, ["rev-parse", `${head}^{tree}`]).stdout.trim() };
  const merged = runGit(git.path, [...controllerArgs(["-c", "merge.ff=true"]), "merge", "--no-edit", ...commitMessageArgs(git, "zachowaj wyniki zadań"), ...missing], true);
  if (merged.code !== 0) {
    if (currentMergeHead(git.path)) abortOpenMerge(git);
    if (headCommit(git.path) !== head) throw new Error(`git merge failed and moved workspace HEAD on ${git.branch}`);
    return undefined;
  }
  const sha = headCommit(git.path);
  return { sha, tree: runGit(git.path, ["rev-parse", `${sha}^{tree}`]).stdout.trim() };
}
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
let flockCall: ((fd: number, operation: number) => number) | null | undefined;
function landFlock(): ((fd: number, operation: number) => number) | null {
  if (flockCall !== undefined) return flockCall;
  try {
    const lib = process.platform === "darwin" ? `libSystem.${suffix}` : "libc.so.6";
    const opened = dlopen(lib, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    flockCall = (fd, operation) => opened.symbols.flock(fd, operation);
  } catch {
    flockCall = null;
  }
  return flockCall;
}
function hostToken(): string {
  return Buffer.from(hostname(), "utf8").toString("base64url");
}
function lockRecord(): string {
  return `${process.pid} ${randomBytes(16).toString("hex")} ${new Date().toISOString()} ${hostToken()}\n`;
}
function ownerLiveness(pid: number): "dead" | "live" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "live";
    return "unknown";
  }
}
function gitBusy(project: string): string | undefined {
  for (const name of ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    const shown = runGit(project, ["rev-parse", "--git-path", name], true);
    if (shown.code !== 0 || !shown.stdout.trim()) return "unknown";
    if (existsSync(resolve(project, shown.stdout.trim()))) return name;
  }
  return undefined;
}
// spawn-pending without child-started is unknown. A started PID that is dead may be reclaimed
// even if the parent died before writing child-finished. Any live PID, foreign host, or incomplete
// record refuses. Target index.lock and MERGE_HEAD are not ownership; landCandidate assesses them
// after the lock is held and must not be cleared here.
function reclaimableLock(text: string): boolean {
  if (!text.endsWith("\n")) return false;
  const lines = text.split("\n").filter((line) => line.length > 0);
  const fields = lines[0]?.trim().split(/\s+/) ?? [];
  if (fields.length !== 4 || !/^[1-9]\d*$/.test(fields[0] ?? "") || !/^[0-9a-f]{32}$/.test(fields[1] ?? "") || !Number.isFinite(Date.parse(fields[2] ?? ""))) return false;
  if (fields[3] !== hostToken()) return false;
  const owner = Number(fields[0]);
  if (!Number.isSafeInteger(owner) || ownerLiveness(owner) !== "dead") return false;
  let pending = false;
  for (const line of lines.slice(1)) {
    if (line === "spawn-pending") {
      if (pending) return false;
      pending = true;
      continue;
    }
    const started = /^child-started ([1-9]\d*)$/.exec(line);
    if (started) {
      if (!pending) return false;
      const pid = Number(started[1]);
      if (!Number.isSafeInteger(pid) || ownerLiveness(pid) !== "dead") return false;
      pending = false;
      continue;
    }
    const finished = /^child-finished ([1-9]\d*)$/.exec(line);
    if (finished) {
      const pid = Number(finished[1]);
      if (!Number.isSafeInteger(pid) || ownerLiveness(pid) !== "dead") return false;
      continue;
    }
    return false;
  }
  return !pending;
}
function lockRefusal(lockPath: string): Error {
  let owner = "PID/czas właściciela niedostępne";
  try {
    const fields = readFileSync(lockPath, "utf8").trim().split(/\s+/);
    if (/^\d+$/.test(fields[0] ?? "")) owner = `PID ${fields[0]}, czas ${fields[2] ?? "niezapisany"}`;
  } catch { /* An unreadable or incomplete lock still blocks landing. */ }
  return new Error(`land-locked: ${lockPath}; ${owner}; usuń tylko, gdy ten proces już nie żyje`);
}
function unlockFd(fd: number): void {
  const flock = landFlock();
  if (!flock) return;
  try { flock(fd, LOCK_UN); } catch { /* already closed */ }
}
function releaseOwnLock(fd: number, lockPath: string): void {
  try {
    const owned = fstatSync(fd);
    try {
      const current = statSync(lockPath);
      if (owned.dev === current.dev && owned.ino === current.ino) unlinkSync(lockPath);
    } catch {
      // The lock name is already gone. Do not recreate or replace it.
    }
  } finally {
    unlockFd(fd);
    try { closeSync(fd); } catch { /* already closed */ }
  }
}
function reclaimStaleLock(lockPath: string): boolean {
  const flock = landFlock();
  if (!flock) return false;
  let lockFd: number;
  try { lockFd = openSync(lockPath, "r"); }
  catch { return false; }
  try {
    if (flock(lockFd, LOCK_EX | LOCK_NB) !== 0) return false;
    const pinned = fstatSync(lockFd);
    let named;
    try { named = statSync(lockPath); }
    catch { return false; }
    if (named.dev !== pinned.dev || named.ino !== pinned.ino) return false;
    if (!reclaimableLock(readFileSync(lockPath, "utf8"))) return false;
    const again = statSync(lockPath);
    if (again.dev !== pinned.dev || again.ino !== pinned.ino) return false;
    unlinkSync(lockPath);
    try {
      statSync(lockPath);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  } finally {
    unlockFd(lockFd);
    try { closeSync(lockFd); } catch { /* already closed */ }
  }
}
function createLandLock(lockPath: string): number | undefined {
  let fd: number;
  try { fd = openSync(lockPath, "ax"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EISDIR") return undefined;
    throw error;
  }
  const flock = landFlock();
  if (!flock || flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    releaseOwnLock(fd, lockPath);
    throw new Error(`land-locked: ${lockPath}; exclusive flock unavailable; usuń tylko, gdy ten proces już nie żyje`);
  }
  try {
    writeSync(fd, lockRecord());
    fsyncSync(fd);
    return fd;
  } catch (error) {
    releaseOwnLock(fd, lockPath);
    throw error;
  }
}
function canonicalGitPath(cwd: string, name: string): string {
  const shown = runGit(cwd, ["rev-parse", "--git-path", name], true);
  if (shown.code !== 0 || !shown.stdout.trim()) throw new Error(`Refusing to abort: cannot resolve ${name}.`);
  const file = resolve(cwd, shown.stdout.trim());
  const parent = dirname(file);
  try { return join(realpathSync(parent), file.slice(parent.length + 1)); }
  catch { return file; }
}
function removeOwnIndexLock(root: string, path: string, branch: string): void {
  const own = canonicalGitPath(path, "index.lock");
  const player = canonicalGitPath(root, "index.lock");
  if (own === player) throw new Error("Refusing to remove the player target index.lock.");
  const ownDir = realpathSync(runGit(path, ["rev-parse", "--absolute-git-dir"]).stdout.trim());
  const playerDir = realpathSync(runGit(root, ["rev-parse", "--absolute-git-dir"]).stdout.trim());
  if (ownDir === playerDir || !covers(ownDir, own)) throw new Error(`Refusing to remove index.lock outside ${branch}.`);
  if (!existsSync(own)) return;
  const info = lstatSync(own);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Refusing to remove non-file index.lock on ${branch}.`);
  unlinkSync(own);
}
// Resume recovery only. Caller has proved the controller and children are stopped.
// Removes a stale index.lock only in the verified Caissa worktree, even when MERGE_HEAD is absent,
// then aborts that merge unless it is the recorded target repair. Never touches the player target.
export function abortOwnMerge(project: string, git: GitWorkspace, preserveTarget?: string): boolean {
  assertId(git.id);
  assertBranch(git.branch);
  assertHash(git.baseSha, "baseSha");
  assertHash(git.startSha, "startSha");
  const task = git.branch.startsWith(`caissa/${git.id}/`) ? git.branch.slice(`caissa/${git.id}/`.length) : "";
  if (!task || task.includes("/") || !jobId.test(task)) throw new Error(`Refusing to abort unexpected branch ${git.branch}.`);
  const root = realpathSync(project);
  let path: string;
  try { path = realpathSync(git.path); }
  catch { throw new Error(`Refusing to abort ${git.branch}: worktree is not the registered external worktree.`); }
  const meta = join(path, ".git");
  if (path === root || covers(path, root) || !existsSync(meta) || lstatSync(meta).isDirectory() || (covers(root, path) && !covers(gitCommonDir(root), path))) {
    throw new Error("Refusing to abort the player target.");
  }
  if (gitCommonDir(path) !== gitCommonDir(root)) throw new Error(`Refusing to abort ${git.branch}: worktree is not in this repository.`);
  const refName = `refs/heads/${git.branch}`;
  const matches = registeredWorktrees(root).filter((row) => row.branch === refName);
  if (matches.length !== 1) throw new Error(`Refusing to abort ${git.branch}: worktree is not the registered external worktree.`);
  if (realpathSync(matches[0]!.path) !== path) throw new Error(`Refusing to abort ${git.branch}: worktree is not the registered external worktree.`);
  const toplevel = realpathSync(runGit(path, ["rev-parse", "--show-toplevel"]).stdout.trim());
  if (toplevel !== path || toplevel === root) throw new Error("Refusing to abort the player target.");
  const checked = runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
  if (checked.code !== 0 || checked.stdout.trim() !== git.branch) throw new Error(`Refusing to abort unexpected branch ${checked.stdout.trim() || git.branch}.`);
  if (runGit(root, ["rev-parse", "--verify", "--end-of-options", refName], true).code !== 0) throw new Error(`Refusing to abort ${git.branch}: worktree is not the registered external worktree.`);
  const ownMerge = canonicalGitPath(path, "MERGE_HEAD");
  const playerMerge = canonicalGitPath(root, "MERGE_HEAD");
  if (ownMerge === playerMerge) throw new Error("Refusing to abort the player target.");
  removeOwnIndexLock(root, path, git.branch);
  const mergeHead = currentMergeHead(path);
  if (!mergeHead || mergeHead === preserveTarget) return false;
  const before = runGit(path, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  const aborted = runGit(path, ["merge", "--abort"], true);
  const still = runGit(path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).code === 0;
  const head = runGit(path, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (aborted.code !== 0 || still || head !== before) throw new Error(`merge abort failed on ${git.branch}`);
  return true;
}

// The holder is a fast-forward plus a few asserts, or resume's checkpoint, not a model call.
// After the limit the refusal is the same land-locked message as an immediate miss.
export const landLockWaitMs = 2_000;
const landLockPollMs = 25;

export async function withLandLock<T>(project: string, action: () => T | Promise<T>): Promise<T> {
  const lockPath = join(gitCommonDir(project), "land.lock");
  const deadline = Date.now() + landLockWaitMs;
  let fd = createLandLock(lockPath);
  while (fd === undefined) {
    if (reclaimStaleLock(lockPath)) fd = createLandLock(lockPath);
    if (fd !== undefined) break;
    if (Date.now() >= deadline) throw lockRefusal(lockPath);
    await Bun.sleep(landLockPollMs);
    fd = createLandLock(lockPath);
  }
  try {
    return await landSession.run({ fd, lockPath }, action);
  } finally {
    releaseOwnLock(fd, lockPath);
  }
}
export function landCandidate(project: string, git: GitWorkspace, expectedHead: string, sha: string): LandResult {
  assertHash(expectedHead, "expectedHead");
  assertHash(sha, "candidate");
  requireTargetBranch(project, git.baseBranch);
  const busy = gitBusy(project);
  if (busy) throw new Error(`target-busy: ${busy}`);
  const head = runGit(project, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  assertHash(head, "HEAD");
  const ref = targetHead(project, git.baseBranch);
  runGit(project, ["cat-file", "-e", `${sha}^{commit}`]);
  assertNoSecretRange(project, expectedHead, sha);
  if (containsCommit(project, sha, head) && containsCommit(project, sha, ref)) return { status: "landed", sha };
  if (!containsCommit(project, expectedHead, sha)) throw new Error(`Candidate ${sha} does not contain expected HEAD ${expectedHead}.`);
  if (head !== expectedHead || ref !== expectedHead) return { status: "target-moved", head: ref !== expectedHead ? ref : head };
  const merged = runGit(project, [...controllerArgs(["-c", "merge.ff=only"]), "merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", sha], true);
  const after = runGit(project, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (merged.code === 0 && after === sha) return { status: "landed", sha };
  if (after !== head && containsCommit(project, sha, after)) return { status: "landed", sha };
  throw new Error(`Fast-forward refused: ${merged.stderr.trim() || merged.stdout.trim()}`);
}
export function assertTargetHead(project: string, git: GitWorkspace, sha: string): void {
  assertHash(sha, "target HEAD");
  requireTargetBranch(project, git.baseBranch);
  const head = runGit(project, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (!containsCommit(project, sha, head)) throw new Error(`Target HEAD ${head} is not ${sha}.`);
}
export function revertArgs(project: string, sha: string, expectedHead: string): string[] {
  assertHash(sha, "revert");
  assertHash(expectedHead, "expectedHead");
  runGit(project, ["cat-file", "-e", `${sha}^{commit}`]);
  const shown = runGit(project, ["rev-list", "--parents", "-n", "1", sha]);
  const parents = shown.stdout.trim().split(" ").slice(1);
  if (parents.length < 2) return ["revert", sha];
  // Catchup merges the target into the job, so parent 1 is the job tip and the parent equal to expectedHead
  // is the target. That parent is the mainline: usually -m 2, which undoes the worker delta. -m 1 would drop the target.
  const direct = parents.indexOf(expectedHead);
  if (direct >= 0) return ["revert", "-m", String(direct + 1), sha];
  let chosen = -1;
  let distance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < parents.length; index++) {
    const parent = parents[index]!;
    if (runGit(project, ["merge-base", "--is-ancestor", expectedHead, parent], true).code !== 0) continue;
    const count = Number(runGit(project, ["rev-list", "--count", `${expectedHead}..${parent}`]).stdout.trim());
    if (count < distance || (count === distance && index > chosen)) {
      distance = count;
      chosen = index;
    }
  }
  if (chosen < 0) throw new Error(`expectedHead ${expectedHead} is not a parent of merge ${sha}.`);
  return ["revert", "-m", String(chosen + 1), sha];
}

export function createCheckout(project: string, sha: string, id?: string): string {
  assertHash(sha, "checkout");
  const root = realpathSync(project);
  const path = allocateCheckout(root, id);
  try {
    runGit(root, ["worktree", "add", "--detach", path, sha]);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  const head = runGit(path, ["rev-parse", "HEAD"]).stdout.trim();
  if (head !== sha) throw new Error(`Checkout HEAD ${head} is not the expected commit ${sha}.`);
  return path;
}

function safeCheckoutPath(root: string, rel: string): string {
  const cleaned = rel.replace(/\/+$/, "");
  if (!cleaned || cleaned.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Refusing to clean an unsafe checkout path.");
  const full = resolve(root, cleaned);
  if (!covers(resolve(root), full)) throw new Error("Refusing to delete outside the checkout.");
  return full;
}
function discardResidue(path: string): void {
  const entries = statusEntries(path, true);
  const restore = entries.filter((entry) => entry.code !== "??" && entry.code !== "!!").flatMap((entry) => [entry.path, entry.orig].filter((rel): rel is string => !!rel));
  if (restore.length) {
    const unique = [...new Set(restore)];
    const restored = runGit(path, ["restore", "--source=HEAD", "--worktree", "--staged", "--", ...unique], true);
    if (restored.code !== 0) {
      for (const rel of unique) {
        if (runGit(path, ["restore", "--source=HEAD", "--worktree", "--staged", "--", rel], true).code !== 0) {
          runGit(path, ["rm", "--cached", "--ignore-unmatch", "--", rel], true);
          rmSync(safeCheckoutPath(path, rel), { recursive: true, force: true });
        }
      }
    }
  }
  for (const entry of statusEntries(path, true).filter((item) => item.code === "??" || item.code === "!!")) {
    rmSync(safeCheckoutPath(path, entry.path), { recursive: true, force: true });
  }
  rmSync(join(path, "node_modules"), { recursive: true, force: true });
}

// Discards checkout-local residue. Call only for ephemeral check/review checkouts or test-owned worktrees.
export function removeCheckout(path: string): void {
  if (!existsSync(path)) return;
  const resolved = realpathSync(path);
  const meta = join(resolved, ".git");
  if (!existsSync(meta)) throw new Error(`Not a git checkout: ${path}`);
  if (lstatSync(meta).isDirectory()) throw new Error("Refusing to remove the main worktree.");
  discardResidue(resolved);
  const removed = runGit(resolved, ["worktree", "remove", resolved], true);
  if (removed.code !== 0) throw new Error(`git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim()}`);
  pruneEmptyWorktreeParents(resolved);
}
// rmdir only. A non-empty parent, including another checkout or a foreign file, stops the walk.
// Never removes CAISSA_HOME/wt itself.
function pruneEmptyWorktreeParents(removed: string): void {
  const base = join(caissaHome(), "wt");
  if (!existsSync(base)) return;
  let boundary: string;
  try { boundary = realpathSync(base); } catch { return; }
  let current = dirname(removed);
  while (current !== boundary && covers(boundary, current)) {
    try { rmdirSync(current); }
    catch { return; }
    current = dirname(current);
  }
}

export function assertCommit(project: string, sha: string, tree: string): void {
  assertHash(sha, "commit");
  assertHash(tree, "tree");
  const actual = runGit(project, ["rev-parse", "--verify", `${sha}^{tree}`]).stdout.trim();
  if (actual !== tree) throw new Error("Candidate tree does not match the recorded commit.");
  runGit(project, ["cat-file", "-e", `${sha}^{commit}`]);
}

export function assertCleanCheckout(path: string, sha: string): void {
  assertHash(sha, "checkout");
  const head = runGit(path, ["rev-parse", "HEAD"]).stdout.trim();
  if (head !== sha) throw new Error(`Checkout HEAD ${head} is not the expected commit ${sha}.`);
  if (runGit(path, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim() !== "HEAD") throw new Error("Checkout must be detached at the candidate commit.");
  const status = runGit(path, ["status", "--porcelain"]).stdout.trim();
  if (status) throw new Error("Checkout is not clean.");
}

// T123 maps epilog, checked by the controller instead of the arbiter, in the pawn checkout and again under land.lock.
// Each commit from the candidate to the maps tip on its own tree (Grok council 2026-10-25): an intermediate commit, a gitlink hidden by
// diff.ignoreSubmodules, a replace object, a symlink or a path the arbiter judged in the candidate delta never lands.
export function assertMapsCommits(cwd: string, expectedHead: string, candidate: string, sha: string, allowed: (path: string, status: string) => boolean): void {
  assertHash(sha, "maps");
  if (sha === candidate) return;
  if (!containsCommit(cwd, candidate, sha)) throw new Error(`commit map ${sha} nie leży na kandydacie ${candidate}`);
  const git = (args: string[]) => runGit(cwd, ["--no-replace-objects", "-c", "diff.ignoreSubmodules=none", ...args]).stdout;
  const evaluated = new Set(git(["diff", "--name-only", "-z", "--no-renames", expectedHead, candidate]).split("\0").filter(Boolean));
  for (const line of git(["rev-list", "--reverse", "--parents", `${candidate}..${sha}`]).split("\n").filter(Boolean)) {
    const [commit, ...parents] = line.split(" ");
    if (parents.length !== 1) throw new Error(`commit map ${commit} ma ${parents.length} rodziców; dozwolone są tylko zwykłe commity`);
    const fields = git(["diff-tree", "-r", "-z", "--no-renames", parents[0]!, commit!]).split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [before, after, , , status = ""] = fields[index]!.replace(/^:/, "").split(" ");
      const path = fields[index + 1]!;
      if (![before, after].every((mode) => mode === "000000" || mode === "100644")) throw new Error(`commit map ${commit!.slice(0, 7)}: ${path} ma tryb ${after}; mapy to zwykłe pliki 100644`);
      if (evaluated.has(path)) throw new Error(`commit map ${commit!.slice(0, 7)}: ${path} należy do delty kandydata, którą ocenił arbiter`);
      if (!allowed(path, status)) throw new Error(`commit map ${commit!.slice(0, 7)} wychodzi poza allowlistę: ${path}`);
    }
  }
  assertNoSecretRange(cwd, candidate, sha);
}

export function mapsTip(checkout: string): string {
  if (runGit(checkout, ["status", "--porcelain"]).stdout.trim()) throw new Error("pion zostawił niezacommitowane zmiany");
  return runGit(checkout, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
}

// After a catch-up the map commits move onto the new candidate; a conflict sends the pawn again.
export function cherryPickMaps(checkout: string, from: string, to: string): boolean {
  if (runGit(checkout, controllerArgs(["cherry-pick", "--allow-empty", `${from}..${to}`]), true).code === 0) return true;
  runGit(checkout, ["cherry-pick", "--abort"], true);
  return false;
}

export function dirtyPaths(project: string): string[] {
  return statusEntries(project).flatMap((entry) => [entry.path, entry.orig].filter((path): path is string => !!path));
}


const lockfileNames: Record<string, true> = { "bun.lock": true, "bun.lockb": true, "package-lock.json": true, "pnpm-lock.yaml": true, "yarn.lock": true };
function lockfileInstall(dir: string): string[] | undefined {
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return ["bun", "install", "--frozen-lockfile"];
  if (existsSync(join(dir, "package-lock.json"))) return ["npm", "ci"];
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return ["pnpm", "install", "--frozen-lockfile"];
  if (existsSync(join(dir, "yarn.lock"))) return ["yarn", "install", "--frozen-lockfile"];
  return undefined;
}
// S-15 channel-videos (client-app): the candidate added mediabunny to package-lock.json, the warm clone came from the project without it,
// and lint, astro check and build failed on "Cannot find module" with nothing for a correction round to fix.
function lockfileChanged(source: string, target: string): boolean {
  const name = Object.keys(lockfileNames).find((name) => existsSync(join(target, name)));
  return Boolean(name) && (!existsSync(join(source, name!)) || !readFileSync(join(source, name!)).equals(readFileSync(join(target, name!))));
}
function trackedFiles(cwd: string): string[] | undefined {
  if (!gitBin() || !existsSync(join(cwd, ".git"))) return undefined;
  return runGit(cwd, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean);
}
function nestedLockDir(rel: string): string | undefined {
  const name = rel.split("/").pop() ?? "";
  if (!rel.includes("/") || !Object.hasOwn(lockfileNames, name)) return undefined;
  const parts = dirname(rel).split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part === "node_modules")) return undefined;
  return parts.join("/");
}
// A lockfile tracked only in the source, or a target that is not a Git checkout, is not a place to invent modules.
function nestedLockDirs(source: string, target: string): string[] {
  const tracked = trackedFiles(source);
  const checkout = tracked ? trackedFiles(target) : undefined;
  if (!tracked || !checkout) return [];
  const present = new Set(checkout);
  return [...new Set(tracked.flatMap((rel) => {
    const dir = nestedLockDir(rel);
    return dir && present.has(rel) ? [dir] : [];
  }))].sort();
}
// A committed lockfile can be reached through a worktree symlink that replaced its directory.
function sourcePackage(project: string, relativeDir: string): string | undefined {
  const root = realpathSync(project);
  let current = project;
  for (const part of relativeDir.split("/")) {
    current = join(current, part);
    let info;
    try { info = lstatSync(current); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      let real: string;
      try { real = realpathSync(current); }
      catch { throw new Error("node_modules symlink escapes the project."); }
      if (!covers(root, real)) throw new Error("node_modules symlink escapes the project.");
      if (!lstatSync(real).isDirectory()) return undefined;
    } else if (!info.isDirectory()) return undefined;
  }
  return current;
}
function nestedDestination(target: string, relativeDir: string): string {
  const root = realpathSync(target);
  let current = target;
  for (const part of [...relativeDir.split("/"), "node_modules"]) {
    current = join(current, part);
    let info;
    try { info = lstatSync(current); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") break;
      throw error;
    }
    if (!info.isSymbolicLink()) continue;
    let real: string;
    try { real = realpathSync(current); }
    catch { throw new Error("Refusing to clone node_modules outside the workspace."); }
    if (!covers(root, real)) throw new Error("Refusing to clone node_modules outside the workspace.");
  }
  const destination = join(target, relativeDir, "node_modules");
  if (!covers(resolve(target), resolve(destination))) throw new Error("Refusing to clone node_modules outside the workspace.");
  return destination;
}
// A full copy of node_modules on a nearly full disk ends in a half-written tree and a vague "copy failed"; refuse with the way out instead.
function assertRoomForCopy(source: string, destination: string): void {
  const du = Bun.spawnSync([Bun.which("du", { PATH: process.env.PATH ?? "" }) ?? "du", "-sk", source], { stdout: "pipe", stderr: "pipe" });
  const needKb = du.exitCode === 0 ? Number.parseInt(du.stdout.toString(), 10) : NaN;
  if (!Number.isFinite(needKb)) return;
  const fs = statfsSync(dirname(destination));
  const freeKb = Number(fs.bavail) * Number(fs.bsize) / 1024;
  if (freeKb < needKb * 1.1) throw new Error(`Za mało miejsca na dysku na kopię node_modules (potrzeba ${(needKb / 1048576).toFixed(1)} GB, wolne ${(freeKb / 1048576).toFixed(1)} GB): uruchom \`caissa prune\`.`);
}
function cloneModules(source: string, destination: string): "clone-cow" | "clone-copy" {
  const cp = Bun.which("cp", { PATH: process.env.PATH ?? "" });
  if (!cp) throw new Error("cp is not on PATH.");
  mkdirSync(dirname(destination), { recursive: true });
  // macOS cp -c clones on APFS; GNU cp has no -c, so Linux asks for a reflink and falls to a full copy (ext4). Hardlinks are out: a tool
  // rewriting a file in place in the worktree would change the player's own node_modules.
  const clone = Bun.spawnSync([cp, ...(process.platform === "darwin" ? ["-cR"] : ["--reflink=always", "-R"]), source, destination], { stdout: "pipe", stderr: "pipe" });
  if (clone.exitCode === 0 && existsSync(destination) && lstatSync(destination).isDirectory() && !lstatSync(destination).isSymbolicLink()) return "clone-cow";
  // A failed clone can leave a partial directory. Remove only that directory so cp -R does not nest another node_modules inside it.
  rmSync(destination, { recursive: true, force: true });
  assertRoomForCopy(source, destination);
  const copy = Bun.spawnSync([cp, "-R", source, destination], { stdout: "pipe", stderr: "pipe" });
  if (copy.exitCode !== 0 || !existsSync(destination)) throw new Error("node_modules copy failed.");
  return "clone-copy";
}
function modulesSource(directory: string, project = directory): string | undefined {
  const path = join(directory, "node_modules");
  if (!existsSync(path)) return undefined;
  const info = lstatSync(path);
  if (info.isSymbolicLink()) {
    const real = realpathSync(path);
    if (!covers(realpathSync(project), real)) throw new Error("node_modules symlink escapes the project.");
    if (!lstatSync(real).isDirectory()) throw new Error("node_modules is not a directory.");
    return real;
  }
  if (!info.isDirectory()) throw new Error("node_modules is not a directory.");
  return path;
}
function copyEnvFiles(source: string, target: string): void {
  const root = realpathSync(source), destination = realpathSync(target);
  if (root === destination) throw new Error("Setup source and target must be different directories.");
  function copy(directory: string, relative: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
      const from = join(directory, entry.name), path = join(relative, entry.name);
      if (entry.isDirectory()) copy(from, path);
      else if (entry.isFile() && isEnvPath(entry.name)) {
        const dest = join(destination, path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(from));
      }
    }
  }
  copy(root, "");
}
function writeSetupEvidence(directory: string, label: string, report: SetupReport): void {
  if (!evidenceLabel.test(label)) throw new Error("Invalid setup evidence label.");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `setup-${label}.json`), JSON.stringify(report, null, 2) + "\n");
}

export async function setupWorkspace(source: string, target: string, brief: { setup?: { argv: string[]; timeoutMs?: number } }, evidenceDirectory: string, label: string): Promise<SetupReport> {
  if (!evidenceLabel.test(label)) throw new Error("Invalid setup evidence label.");
  const started = performance.now();
  mkdirSync(evidenceDirectory, { recursive: true });
  let method: SetupReport["method"] = "none";
  let temperature: SetupReport["temperature"] = "warm";
  let exit: number | null = null;
  const nested: NonNullable<SetupReport["nested"]> = [];
  const evidence = (status: SetupReport["status"], code: number | null): SetupReport => {
    const report: SetupReport = { temperature, method, durationMs: performance.now() - started, status, exit: code };
    if (nested.length) report.nested = nested;
    return report;
  };
  try {
    const modules = modulesSource(source);
    if (modules) method = cloneModules(modules, join(target, "node_modules"));
    // A changed lockfile installs on top of the warm clone. npm ci wipes that clone, yet it stays frozen: checks must see exactly the committed
    // lockfile, as CI does, and npm install would quietly rewrite a lockfile out of sync with package.json instead of failing here.
    const reinstall = modules && lockfileChanged(source, target);
    if (!modules || reinstall) {
      const command = lockfileInstall(target) ?? lockfileInstall(source);
      if (command) {
        if (reinstall) method = "clone-install";
        else { method = "install"; temperature = "cold"; }
        const installed = await runProcess({
          argv: command, cwd: target, env: workerEnv(),
          stdout: join(evidenceDirectory, `setup-${label}.deps.stdout`), stderr: join(evidenceDirectory, `setup-${label}.deps.stderr`),
          timeoutMs: defaultTimeouts.checkMs,
        });
        exit = installed.exit;
        if (installed.exit !== 0) throw new Error(`Frozen dependency installation failed with exit ${installed.exit}.`);
      }
    }
    for (const dir of nestedLockDirs(source, target)) {
      const packageDir = sourcePackage(source, dir);
      if (!packageDir) continue;
      const cloned = modulesSource(packageDir, source);
      if (!cloned) continue;
      nested.push({ path: dir, method: cloneModules(cloned, nestedDestination(target, dir)) });
    }
    copyEnvFiles(source, target);
    if (brief.setup) {
      if (!Array.isArray(brief.setup.argv) || !brief.setup.argv.length || brief.setup.argv.some((arg) => typeof arg !== "string" || !arg)) throw new Error("setup.argv must be a non-empty command.");
      const ran = await runProcess({
        argv: brief.setup.argv, cwd: target, env: workerEnv(),
        stdout: join(evidenceDirectory, `setup-${label}.stdout`), stderr: join(evidenceDirectory, `setup-${label}.stderr`),
        timeoutMs: timeoutMs(brief.setup.timeoutMs, defaultTimeouts.checkMs),
      });
      exit = ran.exit;
      if (ran.exit !== 0) throw new Error(`Setup command failed with exit ${ran.exit}.`);
    }
    const report = evidence("ready", 0);
    writeSetupEvidence(evidenceDirectory, label, report);
    return report;
  } catch (error) {
    writeSetupEvidence(evidenceDirectory, label, evidence("blocked", exit));
    throw error;
  }
}
