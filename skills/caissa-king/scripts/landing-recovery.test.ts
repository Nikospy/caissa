import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { abortOwnMerge, captureCandidate, catchupTarget, committedTaskResult, createTaskWorkspace, createWorkspace, inspectGit, landCandidate, landLockWaitMs, mergeTaskCommits, recoverWorkspace, removeCheckout, withLandLock } from "./workspace.ts";
import type { GitWorkspace } from "./workspace.ts";

const roots: string[] = [];
const created: string[] = [];
const originalPath = process.env.PATH;
const realGit = Bun.which("git", { PATH: originalPath ?? "" });

afterEach(() => {
  process.env.PATH = originalPath;
  for (const path of created.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hermetic(root: string): string {
  if (!realGit) throw new Error("git is required for landing tests");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh
printf '%s\\n' "$@" >> ${JSON.stringify(log)}
for arg in "$@"; do
  case "$arg" in
    --force|--hard|stash|rebase|--squash)
      echo "refusing $arg" >&2
      exit 97
      ;;
  esac
done
exec ${JSON.stringify(realGit)} "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = bin;
  return log;
}
function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function commit(cwd: string, message: string) {
  git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", message]);
}
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-recover-"));
  roots.push(root);
  hermetic(root);
  const path = join(root, "project");
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(join(path, ".gitignore"), "node_modules/\n.env*\n");
  git(path, ["init", "-b", "main"]);
  git(path, ["add", "."]);
  commit(path, "base");
  return path;
}
function workspace(path = project()): GitWorkspace {
  const base = inspectGit(path, "job");
  const createdWorkspace = createWorkspace(path, "job", base);
  created.push(createdWorkspace.path);
  return createdWorkspace;
}
function commonDir(path: string): string {
  const raw = git(path, ["rev-parse", "--git-common-dir"]);
  return raw.startsWith("/") ? raw : join(path, raw);
}
function merges(log: string): number {
  return readFileSync(log, "utf8").split("\n").filter((line) => line === "merge").length;
}
async function deadPid(): Promise<number> {
  const child = Bun.spawn(["/bin/sh", "-c", "exit 0"], { stdout: "ignore", stderr: "ignore" });
  const pid = child.pid;
  await child.exited;
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
    throw error;
  }
  throw new Error(`exited pid ${pid} is still visible`);
}
async function hostToken(path: string, lock: string): Promise<string> {
  let host = "";
  await withLandLock(path, async () => {
    host = readFileSync(lock, "utf8").trim().split(/\s+/)[3] ?? "";
  });
  if (!host) throw new Error("lock did not record a host");
  return host;
}
function ownerLock(pid: number, host: string, extra = ""): string {
  return `${pid} ${"a".repeat(32)} ${new Date().toISOString()} ${host}\n${extra}`;
}

test("a dead same-host land lock is reclaimed despite target index.lock, and a live, foreign, incomplete, or pending lock is not", async () => {
  const path = project();
  const lock = join(commonDir(path), "land.lock");
  const host = await hostToken(path, lock);
  const dead = await deadPid();
  writeFileSync(lock, ownerLock(dead, host));
  expect(await withLandLock(path, async () => "reclaimed")).toBe("reclaimed");
  expect(existsSync(lock)).toBe(false);

  writeFileSync(lock, ownerLock(process.pid, host));
  const live = readFileSync(lock, "utf8");
  await expect(withLandLock(path, async () => "stolen")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(live);

  writeFileSync(lock, ownerLock(dead, "bm90LWhvc3Q"));
  const foreign = readFileSync(lock, "utf8");
  await expect(withLandLock(path, async () => "foreign")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(foreign);

  writeFileSync(lock, `${dead} abcdef\n`);
  await expect(withLandLock(path, async () => "partial")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(`${dead} abcdef\n`);

  const truncated = ownerLock(dead, host, `spawn-pending\nchild-started ${dead}`);
  writeFileSync(lock, truncated);
  await expect(withLandLock(path, async () => "truncated-pid")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(truncated);

  writeFileSync(lock, ownerLock(dead, host, "spawn-pending\n"));
  const pending = readFileSync(lock, "utf8");
  await expect(withLandLock(path, async () => "in-flight")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(pending);
  writeFileSync(lock, ownerLock(dead, host, `spawn-pending\nchild-started ${dead}\n`));
  expect(await withLandLock(path, async () => "started-dead")).toBe("started-dead");
  expect(existsSync(lock)).toBe(false);

  writeFileSync(lock, ownerLock(dead, host));
  const index = git(path, ["rev-parse", "--git-path", "index.lock"]);
  const indexPath = index.startsWith("/") ? index : join(path, index);
  writeFileSync(indexPath, "busy\n");
  const tree = readFileSync(join(path, "src/app.ts"), "utf8");
  expect(await withLandLock(path, async () => "reclaimed-despite-index-lock")).toBe("reclaimed-despite-index-lock");
  expect(existsSync(lock)).toBe(false);
  expect(readFileSync(indexPath, "utf8")).toBe("busy\n");
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe(tree);
  writeFileSync(lock, ownerLock(process.pid, host));
  const liveBusy = readFileSync(lock, "utf8");
  await expect(withLandLock(path, async () => "stolen-while-busy")).rejects.toThrow(/land-locked:/);
  expect(readFileSync(lock, "utf8")).toBe(liveBusy);
  expect(readFileSync(indexPath, "utf8")).toBe("busy\n");
  rmSync(indexPath);
  // Six refusals each wait the full landLockWaitMs; the limit lives here, not only in package.json's --timeout.
}, 6 * landLockWaitMs + 20_000);

test("already landed candidate is returned without a second merge, and target safety still blocks", async () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  const first = landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha);
  expect(first).toEqual({ status: "landed", sha: caught.sha });
  const mergesBefore = merges(log);
  const head = git(path, ["rev-parse", "HEAD"]);
  expect(landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toEqual({ status: "landed", sha: caught.sha });
  expect(git(path, ["rev-parse", "HEAD"])).toBe(head);
  expect(merges(log)).toBe(mergesBefore);
  git(path, ["checkout", "-b", "foreign"]);
  expect(() => landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toThrow(/target-branch: foreign/);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(head);
});

test("dirty porcelain recorded at go does not block landing and the player file remains", async () => {
  const path = project();
  writeFileSync(join(path, "dirty-at-go.md"), "seen\n");
  const gitWorkspace = workspace(path);
  expect(gitWorkspace.sourceStatus).toContain("dirty-at-go.md");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toEqual({ status: "landed", sha: caught.sha });
  expect(git(path, ["rev-parse", "HEAD"])).toBe(caught.sha);
  expect(readFileSync(join(path, "dirty-at-go.md"), "utf8")).toBe("seen\n");
  expect(git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
});

test("recoverWorkspace reuses the exact registered worktree and workspace-missing is only for a total absence", () => {
  const path = project();
  const base = inspectGit(path, "job");
  const gitWorkspace = createWorkspace(path, "job", base);
  created.push(gitWorkspace.path);
  const recovered = recoverWorkspace(path, "job", base);
  expect(recovered.path).toBe(gitWorkspace.path);
  expect(recovered.branch).toBe("caissa/job/integration");
  expect(recovered.startSha).toBe(base.baseSha);
  const task = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(task.path);
  expect(recoverWorkspace(path, "job", base, "model").path).toBe(task.path);

  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 9;\n");
  git(gitWorkspace.path, ["add", "src/app.ts"]);
  commit(gitWorkspace.path, "moved");
  expect(() => recoverWorkspace(path, "job", base)).toThrow(/not at the recorded base/);
  expect(() => recoverWorkspace(path, "job", base)).not.toThrow(/workspace-missing:/);
  removeCheckout(gitWorkspace.path);
  expect(() => recoverWorkspace(path, "job", base)).toThrow(/without a registered worktree/);
  expect(() => recoverWorkspace(path, "job", base)).not.toThrow(/workspace-missing:/);
  git(path, ["branch", "-D", "caissa/job/integration"]);
  expect(() => recoverWorkspace(path, "job", base)).toThrow(/^workspace-missing: caissa\/job\/integration$/);
});

test("merge recovery keeps an already-contained source without merging it again", () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  const model = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(model.path);
  writeFileSync(join(model.path, "src/app.ts"), "export const app = 2;\n");
  git(model.path, ["add", "src/app.ts"]);
  commit(model.path, "model");
  const modelSha = git(model.path, ["rev-parse", "HEAD"]);
  const merged = mergeTaskCommits(gitWorkspace, [{ id: "model", commit: modelSha }]);
  expect(merged.sha).toBe(modelSha);
  gitWorkspace.startSha = gitWorkspace.baseSha;
  const before = merges(log);
  const again = mergeTaskCommits(gitWorkspace, [{ id: "model", commit: modelSha }], { recover: true });
  expect(again.sha).toBe(modelSha);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(modelSha);
  expect(merges(log)).toBe(before);

});

test("committedTaskResult reports a clean commit and leaves dirty WIP untouched", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  expect(committedTaskResult(gitWorkspace)).toBeUndefined();
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 4;\n");
  expect(committedTaskResult(gitWorkspace)).toBeUndefined();
  expect(readFileSync(join(gitWorkspace.path, "src/app.ts"), "utf8")).toContain("app = 4");
  git(gitWorkspace.path, ["add", "src/app.ts"]);
  commit(gitWorkspace.path, "done");
  const sha = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  expect(committedTaskResult(gitWorkspace)).toEqual({ sha, tree: git(gitWorkspace.path, ["rev-parse", "HEAD^{tree}"]) });
});

function gitPath(cwd: string, name: string): string {
  const raw = git(cwd, ["rev-parse", "--git-path", name]);
  return raw.startsWith("/") ? raw : join(cwd, raw);
}
function merging(cwd: string): boolean {
  return Bun.spawnSync(["git", "-C", cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" }).exitCode === 0;
}
function pauseNonFf(cwd: string, sha: string) {
  git(cwd, ["merge", "--no-commit", "--no-ff", sha]);
}

test("dead land lock is taken despite index.lock and landing blocks without a second fast-forward", async () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  const lock = join(commonDir(path), "land.lock");
  const host = await hostToken(path, lock);
  const dead = await deadPid();
  writeFileSync(lock, ownerLock(dead, host, `spawn-pending\nchild-started ${dead}\nchild-finished ${dead}\n`));
  const indexPath = gitPath(path, "index.lock");
  writeFileSync(indexPath, "busy\n");
  const head = git(path, ["rev-parse", "HEAD"]);
  const tree = readFileSync(join(path, "src/app.ts"), "utf8");
  const at = readFileSync(log, "utf8").length;
  await expect(withLandLock(path, async () => landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha))).rejects.toThrow(/target-busy: index\.lock/);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(head);
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe(tree);
  expect(readFileSync(indexPath, "utf8")).toBe("busy\n");
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--ff-only");
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--hard");
  expect(existsSync(lock)).toBe(false);
  rmSync(indexPath);
  expect(landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toEqual({ status: "landed", sha: caught.sha });
  writeFileSync(indexPath, "busy\n");
  const landedAt = readFileSync(log, "utf8").length;
  expect(() => landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toThrow(/target-busy: index\.lock/);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(caught.sha);
  expect(readFileSync(indexPath, "utf8")).toBe("busy\n");
  expect(readFileSync(log, "utf8").slice(landedAt)).not.toContain("--ff-only");
});

test("a local edit that fast-forward would overwrite stays byte-for-byte and is not reset", async () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  writeFileSync(join(path, "src/app.ts"), "partial checkout\n");
  const head = git(path, ["rev-parse", "HEAD"]);
  const at = readFileSync(log, "utf8").length;
  expect(() => landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toThrow(/Fast-forward refused/);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(head);
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe("partial checkout\n");
  expect(readFileSync(log, "utf8").slice(at)).toContain("--ff-only");
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--hard");
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--abort");
  writeFileSync(join(path, "notes.md"), "player\n");
  expect(() => landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toThrow(/Fast-forward refused/);
  expect(readFileSync(join(path, "notes.md"), "utf8")).toBe("player\n");
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe("partial checkout\n");
});

test("abortOwnMerge clears an unfinished non-ff integration merge and recovery repeats only the remaining prefix", () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  const model = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(model.path);
  writeFileSync(join(model.path, "src/app.ts"), "export const app = 2;\n");
  git(model.path, ["add", "src/app.ts"]);
  commit(model.path, "model");
  const modelSha = git(model.path, ["rev-parse", "HEAD"]);
  const endpoint = createTaskWorkspace(path, gitWorkspace, "endpoint");
  created.push(endpoint.path);
  writeFileSync(join(endpoint.path, "src/extra.ts"), "export const extra = 1;\n");
  git(endpoint.path, ["add", "src/extra.ts"]);
  commit(endpoint.path, "endpoint");
  const endpointSha = git(endpoint.path, ["rev-parse", "HEAD"]);
  mergeTaskCommits(gitWorkspace, [{ id: "model", commit: modelSha }]);
  const prefix = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  pauseNonFf(gitWorkspace.path, endpointSha);
  expect(merging(gitWorkspace.path)).toBe(true);
  const player = git(path, ["rev-parse", "HEAD"]);
  expect(abortOwnMerge(path, gitWorkspace)).toBe(true);
  expect(merging(gitWorkspace.path)).toBe(false);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(prefix);
  expect(git(gitWorkspace.path, ["status", "--porcelain"])).toBe("");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
  expect(abortOwnMerge(path, gitWorkspace)).toBe(false);
  const beforeRecover = readFileSync(log, "utf8").length;
  const recovered = mergeTaskCommits({ ...gitWorkspace, startSha: gitWorkspace.baseSha }, [{ id: "model", commit: modelSha }, { id: "endpoint", commit: endpointSha }], { recover: true });
  const added = readFileSync(log, "utf8").slice(beforeRecover);
  const addedLines = added.split("\n");
  const mergeAt = addedLines.indexOf("merge");
  expect(addedLines.indexOf("merge", mergeAt + 1)).toBe(-1);
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", modelSha, recovered.sha])).toBe("");
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", endpointSha, recovered.sha])).toBe("");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
  expect(merging(path)).toBe(false);
});

test("abortOwnMerge clears an unfinished ancestor merge on the task worktree without aborting integration or the player", () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  const model = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(model.path);
  writeFileSync(join(model.path, "src/app.ts"), "export const app = 2;\n");
  git(model.path, ["add", "src/app.ts"]);
  commit(model.path, "model");
  const modelSha = git(model.path, ["rev-parse", "HEAD"]);
  const endpoint = createTaskWorkspace(path, gitWorkspace, "endpoint");
  created.push(endpoint.path);
  writeFileSync(join(endpoint.path, "src/extra.ts"), "export const extra = 1;\n");
  git(endpoint.path, ["add", "src/extra.ts"]);
  commit(endpoint.path, "endpoint");
  const endpointSha = git(endpoint.path, ["rev-parse", "HEAD"]);
  const child = createTaskWorkspace(path, gitWorkspace, "child");
  created.push(child.path);
  mergeTaskCommits(child, [{ id: "model", commit: modelSha }]);
  child.startSha = git(child.path, ["rev-parse", "HEAD"]);
  pauseNonFf(child.path, endpointSha);
  pauseNonFf(gitWorkspace.path, endpointSha);
  const player = git(path, ["rev-parse", "HEAD"]);
  const integrationHead = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  expect(abortOwnMerge(path, child)).toBe(true);
  expect(merging(child.path)).toBe(false);
  expect(git(child.path, ["rev-parse", "HEAD"])).toBe(child.startSha);
  expect(merging(gitWorkspace.path)).toBe(true);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(integrationHead);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
  const beforeRecover = readFileSync(log, "utf8").length;
  const recovered = mergeTaskCommits(child, [{ id: "model", commit: modelSha }, { id: "endpoint", commit: endpointSha }], { recover: true });
  const added = readFileSync(log, "utf8").slice(beforeRecover);
  const addedLines = added.split("\n");
  const mergeAt = addedLines.indexOf("merge");
  expect(addedLines.indexOf("merge", mergeAt + 1)).toBe(-1);
  expect(git(child.path, ["merge-base", "--is-ancestor", endpointSha, recovered.sha])).toBe("");
  expect(merging(gitWorkspace.path)).toBe(true);
  expect(abortOwnMerge(path, gitWorkspace)).toBe(true);
  expect(merging(gitWorkspace.path)).toBe(false);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(integrationHead);
  expect(merging(child.path)).toBe(false);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
});

test("abortOwnMerge clears an unfinished catchup merge and leaves strict catchup unable to abort by itself", async () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  writeFileSync(join(path, "notes.md"), "player move\n");
  git(path, ["add", "notes.md"]);
  commit(path, "player");
  const player = git(path, ["rev-parse", "HEAD"]);
  const before = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  pauseNonFf(gitWorkspace.path, player);
  expect(merging(gitWorkspace.path)).toBe(true);
  const at = readFileSync(log, "utf8").length;
  await expect(catchupTarget(path, gitWorkspace)).rejects.toThrow(/Uncommitted source remains/);
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--abort");
  expect(merging(gitWorkspace.path)).toBe(true);
  const spec = gitPath(gitWorkspace.path, "MERGE_HEAD");
  const synthetic = readFileSync(spec, "utf8");
  expect(abortOwnMerge(path, gitWorkspace)).toBe(true);
  expect(merging(gitWorkspace.path)).toBe(false);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(before);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
  expect(readFileSync(join(path, "notes.md"), "utf8")).toBe("player move\n");
  const caught = await catchupTarget(path, gitWorkspace);
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", player, caught.sha])).toBe("");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(player);
  expect(merging(path)).toBe(false);
  writeFileSync(spec, synthetic);
  const syntheticAt = readFileSync(log, "utf8").length;
  await expect(catchupTarget(path, gitWorkspace)).rejects.toThrow(/merge in progress/);
  expect(readFileSync(spec, "utf8")).toBe(synthetic);
  expect(readFileSync(log, "utf8").slice(syntheticAt)).not.toContain("--abort");
  rmSync(spec);
});

test("abortOwnMerge refuses the player target, a foreign worktree, and unexpected branches", () => {
  const path = project();
  const log = join(dirname(path), "git.log");
  const gitWorkspace = workspace(path);
  const model = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(model.path);
  writeFileSync(join(model.path, "src/app.ts"), "export const app = 2;\n");
  git(model.path, ["add", "src/app.ts"]);
  commit(model.path, "model");
  const modelSha = git(model.path, ["rev-parse", "HEAD"]);
  pauseNonFf(gitWorkspace.path, modelSha);
  git(path, ["checkout", "-b", "side"]);
  writeFileSync(join(path, "side.txt"), "side\n");
  git(path, ["add", "side.txt"]);
  commit(path, "side");
  git(path, ["checkout", "main"]);
  pauseNonFf(path, "side");
  const playerHead = git(path, ["rev-parse", "HEAD"]);
  const playerMerge = readFileSync(gitPath(path, "MERGE_HEAD"), "utf8");
  const ownMerge = readFileSync(gitPath(gitWorkspace.path, "MERGE_HEAD"), "utf8");
  const foreignRoot = join(dirname(path), "foreign");
  mkdirSync(join(foreignRoot, "src"), { recursive: true });
  writeFileSync(join(foreignRoot, "src/app.ts"), "export const app = 9;\n");
  git(foreignRoot, ["init", "-b", "main"]);
  git(foreignRoot, ["add", "."]);
  commit(foreignRoot, "foreign");
  const foreignWt = join(dirname(path), "foreign-wt");
  git(foreignRoot, ["worktree", "add", "-b", "caissa/job/integration", foreignWt, "HEAD"]);
  const foreignMerge = gitPath(foreignWt, "MERGE_HEAD");
  writeFileSync(foreignMerge, `${git(foreignWt, ["rev-parse", "HEAD"])}\n`);
  const foreignBytes = readFileSync(foreignMerge, "utf8");
  const at = readFileSync(log, "utf8").length;
  expect(() => abortOwnMerge(path, { ...gitWorkspace, path })).toThrow(/Refusing to abort the player target/);
  expect(() => abortOwnMerge(path, { ...gitWorkspace, branch: "main" })).toThrow(/Refusing to abort unexpected branch/);
  expect(() => abortOwnMerge(path, { ...gitWorkspace, path: foreignWt })).toThrow(/not in this repository/);
  expect(() => abortOwnMerge(path, { ...gitWorkspace, branch: "caissa/job/missing" })).toThrow(/not the registered external worktree/);
  expect(readFileSync(log, "utf8").slice(at)).not.toContain("--abort");
  expect(readFileSync(gitPath(path, "MERGE_HEAD"), "utf8")).toBe(playerMerge);
  expect(readFileSync(gitPath(gitWorkspace.path, "MERGE_HEAD"), "utf8")).toBe(ownMerge);
  expect(readFileSync(foreignMerge, "utf8")).toBe(foreignBytes);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(playerHead);
  expect(abortOwnMerge(path, gitWorkspace)).toBe(true);
  expect(merging(gitWorkspace.path)).toBe(false);
  expect(readFileSync(gitPath(path, "MERGE_HEAD"), "utf8")).toBe(playerMerge);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(playerHead);
  expect(readFileSync(foreignMerge, "utf8")).toBe(foreignBytes);
  expect(git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
});

test("K7 abortOwnMerge removes only the Caissa index.lock, with or without MERGE_HEAD", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  const model = createTaskWorkspace(path, gitWorkspace, "model");
  created.push(model.path);
  writeFileSync(join(model.path, "src/app.ts"), "export const app = 2;\n");
  git(model.path, ["add", "src/app.ts"]);
  commit(model.path, "model");
  const modelSha = git(model.path, ["rev-parse", "HEAD"]);
  pauseNonFf(gitWorkspace.path, modelSha);
  const ownLock = gitPath(gitWorkspace.path, "index.lock");
  const playerLock = gitPath(path, "index.lock");
  writeFileSync(ownLock, "stale-caissa\n");
  writeFileSync(playerLock, "player-lock\n");
  const playerHead = git(path, ["rev-parse", "HEAD"]);
  expect(abortOwnMerge(path, gitWorkspace)).toBe(true);
  expect(existsSync(ownLock)).toBe(false);
  expect(merging(gitWorkspace.path)).toBe(false);
  expect(readFileSync(playerLock, "utf8")).toBe("player-lock\n");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(playerHead);
  expect(merging(path)).toBe(false);
  writeFileSync(ownLock, "stale-again\n");
  expect(abortOwnMerge(path, gitWorkspace)).toBe(false);
  expect(existsSync(ownLock)).toBe(false);
  expect(readFileSync(playerLock, "utf8")).toBe("player-lock\n");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(playerHead);
});
