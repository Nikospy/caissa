import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCleanCheckout, assertCommit, captureCandidate, createCheckout, createWorkspace, inspectGit, jobStateRoot, outOfScopePaths, removeCheckout, removeUntracked, setupWorkspace, workerEnv } from "./workspace.ts";
import type { GitWorkspace } from "./workspace.ts";

const roots: string[] = [];
const created: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  for (const path of created.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function commit(cwd: string, message: string) {
  git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", message]);
}
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const path = join(root, "project");
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(join(path, "obsolete.md"), "old\n");
  writeFileSync(join(path, ".gitignore"), "node_modules/\n.env*\n");
  git(path, ["init", "-b", "main"]);
  git(path, ["add", "."]);
  commit(path, "base");
  git(path, ["remote", "add", "origin", "https://example.invalid/fixture.git"]);
  return path;
}
function workspace(path = project()): GitWorkspace {
  const base = inspectGit(path, "job");
  const createdWorkspace = createWorkspace(path, "job", base);
  created.push(createdWorkspace.path);
  return createdWorkspace;
}
function config(path: string) {
  return readFileSync(join(path, ".git/config"), "utf8");
}
function failingInstall(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const calls = join(root, "calls.txt");
  writeFileSync(calls, "");
  for (const name of ["bun", "npm", "pnpm", "yarn"]) {
    writeFileSync(join(bin, name), `#!${process.execPath}\nconst fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(1).join(" ") + "\\n"); process.exit(88);\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${originalPath}`;
  return calls;
}

test("a resolved target merge records ancestry even when the worker keeps its entire tree", () => {
  const source = project();
  const worker = workspace(source);
  writeFileSync(join(worker.path, "src/app.ts"), "export const app = 2;\n");
  const before = captureCandidate(worker, ["src/app.ts"]);
  writeFileSync(join(source, "src/app.ts"), "export const app = 3;\n");
  git(source, ["add", "src/app.ts"]);
  commit(source, "target moved");
  const target = git(source, ["rev-parse", "HEAD"]);
  const merging = Bun.spawnSync(["git", "-C", worker.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-edit", target], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  expect(merging.exitCode).toBe(1);
  expect(git(worker.path, ["diff", "--name-only", "--diff-filter=U"])).toBe("src/app.ts");
  writeFileSync(join(worker.path, "src/app.ts"), "export const app = 2;\n");
  git(worker.path, ["add", "src/app.ts"]);
  expect(git(worker.path, ["diff", "--cached", "--quiet"])).toBe("");

  const resolved = captureCandidate({ ...worker, startSha: before.sha }, ["src/app.ts"], "resolve target", target);
  expect(git(worker.path, ["show", "-s", "--format=%P", resolved.sha])).toBe(`${before.sha} ${target}`);
  expect(readFileSync(join(worker.path, "src/app.ts"), "utf8")).toBe("export const app = 2;\n");
  expect(existsSync(git(worker.path, ["rev-parse", "--git-path", "MERGE_HEAD"]))).toBe(false);
});


test("missing Git base is refused, and Git is never executed outside PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const emptyBin = join(root, "bin");
  mkdirSync(emptyBin);
  const plain = join(root, "plain");
  mkdirSync(plain);
  process.env.PATH = emptyBin;
  expect(() => inspectGit(plain, "job")).toThrow(/Caissa wymaga repozytorium Git/);
  expect(() => jobStateRoot(plain)).toThrow(/git init/);
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  expect(() => inspectGit(repo, "job")).toThrow(/PATH/);
  expect(() => jobStateRoot(repo)).toThrow(/git is required/);
});

test("unborn, detached and nested git roots are rejected clearly", () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const unborn = join(root, "unborn");
  mkdirSync(unborn);
  git(unborn, ["init", "-b", "main"]);
  expect(() => inspectGit(unborn, "job")).toThrow(/git add -A && git commit -m base/);
  expect(() => jobStateRoot(unborn)).toThrow(/Caissa wymaga repozytorium Git/);
  const path = project();
  expect(() => inspectGit(join(path, "src"), "job")).toThrow(/repository root/);
  git(path, ["checkout", "--detach"]);
  expect(() => inspectGit(path, "job")).toThrow(/detached HEAD/i);
});

test("tracked environment files block before a worktree is created", () => {
  const path = project();
  writeFileSync(join(path, ".env"), "SECRET=blocked-value\n");
  git(path, ["add", "-f", ".env"]);
  commit(path, "track secret");
  const before = git(path, ["worktree", "list"]);
  expect(() => inspectGit(path, "job")).toThrow(/\.env/);
  expect(git(path, ["worktree", "list"])).toBe(before);
  expect(config(path)).not.toContain("DISABLED");
});



test("worktree stays outside the project without writing shared config", () => {
  const path = project();
  const before = config(path);
  const gitWorkspace = workspace(path);
  expect(gitWorkspace.path.split("/")).not.toContain(".git");
  expect(gitWorkspace.startSha).toBe(gitWorkspace.baseSha);
  expect(existsSync(join(gitWorkspace.path, "src/app.ts"))).toBe(true);
  expect(existsSync(join(gitWorkspace.path, "obsolete.md"))).toBe(true);
  expect(config(path)).toBe(before);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(gitWorkspace.baseSha);
});

test("worker can fetch an approved local repository without a transport-wide refusal", () => {
  const path = project(), gitWorkspace = workspace(path);
  const fetched = Bun.spawnSync(["git", "fetch", path, "HEAD"], {
    cwd: gitWorkspace.path, env: workerEnv(), stdout: "pipe", stderr: "pipe",
  });
  expect(fetched.exitCode, fetched.stderr.toString()).toBe(0);
  expect(git(gitWorkspace.path, ["rev-parse", "FETCH_HEAD"])).toBe(gitWorkspace.baseSha);
});

// Q1b: on a fresh Linux (git clone, no ~/.gitconfig) every worker and pawn commit failed with exit 128 (pomiar.ts: 6 bad of 3).
test("worker without a usable git identity commits as Caissa; an identity git can build, -c and foreign GIT_CONFIG_COUNT stay", () => {
  const keys = ["HOME", "EMAIL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = (gitconfig: string) => {
    const root = mkdtempSync(join(tmpdir(), "caissa-identity-"));
    roots.push(root);
    writeFileSync(join(root, ".gitconfig"), gitconfig);
    process.env.HOME = root;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  };
  const commit = (cwd: string, ...extra: string[]) => {
    const result = Bun.spawnSync(["git", ...extra, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "worker"], { cwd, env: workerEnv(cwd), stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return git(cwd, ["log", "-1", "--format=%an <%ae>"]);
  };
  const caissaEntries = (cwd: string) => Object.entries(workerEnv(cwd)).filter(([key, value]) => key.startsWith("GIT_CONFIG_VALUE_") && (value === "Caissa" || value === "caissa@localhost"));
  try {
    // useConfigOnly: git guesses nothing, on Linux and on a Mac alike.
    home("[user]\n\tuseConfigOnly = true\n");
    const bare = workspace();
    expect(commit(bare.path)).toBe("Caissa <caissa@localhost>"); // (a)
    expect(commit(bare.path, "-c", "user.name=Stub", "-c", "user.email=stub@example.invalid")).toBe("Stub <stub@example.invalid>"); // (b)
    const local = project();
    git(local, ["config", "user.email", "local@example.invalid"]);
    expect(commit(workspace(local).path)).toBe("Caissa <local@example.invalid>"); // (c)
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "12" });
    const foreign = workerEnv(bare.path); // (e)
    expect([foreign.GIT_CONFIG_COUNT, foreign.GIT_CONFIG_KEY_0, foreign.GIT_CONFIG_VALUE_0]).toEqual(["3", "core.abbrev", "12"]);
    expect(commit(bare.path)).toBe("Caissa <caissa@localhost>");
    for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[key];
    // Git builds an identity on its own: the worker's environment stays as it was.
    home("");
    const named = project();
    git(named, ["config", "user.name", "Gracz"]);
    process.env.EMAIL = "env@example.invalid";
    const withEmail = workspace(named);
    expect(caissaEntries(withEmail.path)).toEqual([]); // (f)
    expect(commit(withEmail.path)).toBe("Gracz <env@example.invalid>");
    delete process.env.EMAIL;
    const gecos = project();
    git(gecos, ["config", "user.email", "local@example.invalid"]);
    const fromGecos = workspace(gecos);
    expect(caissaEntries(fromGecos.path)).toEqual([]); // (g): name from GECOS
    expect(commit(fromGecos.path)).not.toStartWith("Caissa ");
  } finally {
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  // (d) test-home identity Test.
  const configured = workspace();
  expect(caissaEntries(configured.path)).toEqual([]);
  expect(commit(configured.path)).toBe("Test <test@example.invalid>");
});


test("capture commits deletions and new source, and keeps a valid worker commit", () => {
  const path = project();
  const before = config(path);
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  git(gitWorkspace.path, ["add", "src/app.ts"]);
  commit(gitWorkspace.path, "worker result");
  const worker = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  rmSync(join(gitWorkspace.path, "obsolete.md"));
  writeFileSync(join(gitWorkspace.path, "src/new.ts"), "export const created = true;\n");
  const candidate = captureCandidate(gitWorkspace, ["src/app.ts", "src/new.ts", "obsolete.md"]);
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", worker, candidate.sha])).toBe("");
  expect(git(path, ["rev-parse", `${candidate.sha}^{tree}`])).toBe(candidate.tree);
  const tree = git(path, ["ls-tree", "-r", "--name-only", candidate.sha]);
  expect(tree).toContain("src/new.ts");
  expect(tree).not.toContain("obsolete.md");
  expect(git(gitWorkspace.path, ["log", "--format=%s", `${gitWorkspace.startSha}..${candidate.sha}`])).toContain("worker result");
  expect(config(path)).toBe(before);
  assertCommit(path, candidate.sha, candidate.tree);
  expect(() => assertCommit(path, candidate.sha, gitWorkspace.baseSha)).toThrow(/tree/);
});

test("capture rejects staged secrets and history that once contained env", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, ".env.test"), "SECRET_TOKEN=fixture-secret-9382\n");
  git(gitWorkspace.path, ["add", "-f", ".env.test"]);
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/index|\.env/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(gitWorkspace.startSha);
  git(gitWorkspace.path, ["rm", "--cached", "--", ".env.test"]);
  rmSync(join(gitWorkspace.path, ".env.test"));
  writeFileSync(join(gitWorkspace.path, ".env.leak"), "once-secret\n");
  git(gitWorkspace.path, ["add", "-f", ".env.leak"]);
  commit(gitWorkspace.path, "add secret");
  rmSync(join(gitWorkspace.path, ".env.leak"));
  git(gitWorkspace.path, ["add", "-f", ".env.leak"]);
  commit(gitWorkspace.path, "delete secret");
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/history|\.env/);
});

test("mixed-case env is excluded from capture and rejected in the index and history", () => {
  const path = project();
  // Exercise the bypass even on a case-insensitive host filesystem.
  git(path, ["config", "core.ignorecase", "false"]);
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/.ENV.local"), "SECRET=not-for-candidate\n");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const candidate = captureCandidate(gitWorkspace, ["src"]);
  expect(git(path, ["ls-tree", "-r", "--name-only", candidate.sha])).not.toContain("src/.ENV.local");
  git(gitWorkspace.path, ["add", "-A"]);
  expect(git(gitWorkspace.path, ["ls-files"])).toContain("src/.ENV.local");
  expect(() => captureCandidate(gitWorkspace, ["src"])).toThrow(/environment file.*index/i);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(candidate.sha);
  commit(gitWorkspace.path, "worker leaked mixed-case env");
  git(gitWorkspace.path, ["rm", "src/.ENV.local"]);
  commit(gitWorkspace.path, "worker removed leaked env");
  expect(() => captureCandidate(gitWorkspace, ["src"])).toThrow(/environment file.*history/i);
});

test("untracked files outside outputs stay untracked and tracked out-of-scope edits are committed", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "notes.md"), "extra\n");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const candidate = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(git(path, ["ls-tree", "-r", "--name-only", candidate.sha])).toContain("src/app.ts");
  expect(git(path, ["ls-tree", "-r", "--name-only", candidate.sha])).not.toContain("notes.md");
  expect(existsSync(join(gitWorkspace.path, "notes.md"))).toBe(true);
  expect(candidate.outOfScope).toEqual([]);
  writeFileSync(join(gitWorkspace.path, "obsolete.md"), "tracked outside\n");
  const unstaged = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(unstaged.sha).not.toBe(candidate.sha);
  expect(git(path, ["show", `${unstaged.sha}:obsolete.md`])).toBe("tracked outside");
  expect(unstaged.outOfScope).toEqual(["obsolete.md"]);
  expect(outOfScopePaths(path, gitWorkspace.startSha, unstaged.sha, ["src/app.ts"])).toEqual(["obsolete.md"]);
  writeFileSync(join(gitWorkspace.path, "caller.ts"), "export const caller = 1;\n");
  git(gitWorkspace.path, ["add", "--", "caller.ts"]);
  const staged = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(git(path, ["show", `${staged.sha}:caller.ts`])).toBe("export const caller = 1;");
  expect(staged.outOfScope).toEqual(["caller.ts", "obsolete.md"]);
  writeFileSync(join(gitWorkspace.path, "fixture.ts"), "export const fixture = 1;\n");
  git(gitWorkspace.path, ["add", "--", "fixture.ts"]);
  commit(gitWorkspace.path, "worker extra");
  const committed = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(committed.sha).toBe(git(gitWorkspace.path, ["rev-parse", "HEAD"]));
  expect(git(gitWorkspace.path, ["log", "-1", "--format=%s"])).toBe("worker extra");
  expect(committed.outOfScope).toEqual(["caller.ts", "fixture.ts", "obsolete.md"]);
  rmSync(join(gitWorkspace.path, "caller.ts"));
  const reverted = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(git(path, ["ls-tree", "-r", "--name-only", reverted.sha])).not.toContain("caller.ts");
  expect(reverted.outOfScope).toEqual(["fixture.ts", "obsolete.md"]);
  expect(outOfScopePaths(path, gitWorkspace.startSha, reverted.sha, ["src/app.ts"])).toEqual(["fixture.ts", "obsolete.md"]);
});

test("a newline path outside outputs is committed intact and reported whole", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  const weird = "caller\nextra.md";
  writeFileSync(join(gitWorkspace.path, weird), "needed\n");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  git(gitWorkspace.path, ["add", "--", weird]);
  const captured = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(captured.outOfScope).toEqual([weird]);
  expect(git(gitWorkspace.path, ["ls-tree", "-r", "-z", "--name-only", captured.sha]).split("\0")).toContain(weird);
  expect(git(path, ["ls-tree", "-r", "--name-only", captured.sha])).toContain("src/app.ts");
});

test("outOfScopePaths is the current range and omits unchanged adopted target content", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const before = captureCandidate(gitWorkspace, ["src/app.ts"]);
  writeFileSync(join(path, "notes.md"), "from target\n");
  git(path, ["add", "notes.md"]);
  commit(path, "target notes");
  const target = git(path, ["rev-parse", "HEAD"]);
  const merged = Bun.spawnSync(["git", "-C", gitWorkspace.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-edit", target], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  expect(merged.exitCode).toBe(0);
  const captured = captureCandidate({ ...gitWorkspace, startSha: before.sha }, ["src/app.ts"], "keep target notes", target);
  expect(captured.outOfScope).toEqual([]);
  expect(outOfScopePaths(path, before.sha, captured.sha, ["src/app.ts"])).toEqual(["notes.md"]);
  expect(outOfScopePaths(path, before.sha, captured.sha, ["src/app.ts"], target)).toEqual([]);
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", target, captured.sha])).toBe("");
  writeFileSync(join(gitWorkspace.path, "notes.md"), "worker extra\n");
  const changed = captureCandidate({ ...gitWorkspace, startSha: before.sha }, ["src/app.ts"], "worker notes", target);
  expect(changed.outOfScope).toEqual(["notes.md"]);
  writeFileSync(join(gitWorkspace.path, "notes.md"), "from target\n");
  const restored = captureCandidate({ ...gitWorkspace, startSha: before.sha }, ["src/app.ts"], "restore notes", target);
  expect(restored.outOfScope).toEqual([]);
  expect(outOfScopePaths(path, before.sha, restored.sha, ["src/app.ts"])).toEqual(["notes.md"]);
  expect(outOfScopePaths(path, before.sha, changed.sha, ["src/app.ts"], target)).toEqual(["notes.md"]);
});

test("escaping symlinks and coordination links are rejected inside or outside outputs", () => {
  const path = project();
  const outside = join(path, "..", "outside.txt");
  writeFileSync(outside, "secret\n");
  const gitWorkspace = workspace(path);
  symlinkSync(outside, join(gitWorkspace.path, "external-link"));
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const ignored = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(git(path, ["ls-tree", "-r", "--name-only", ignored.sha])).not.toContain("external-link");
  expect(ignored.outOfScope).toEqual([]);
  expect(existsSync(join(gitWorkspace.path, "external-link"))).toBe(true);
  symlinkSync("src/app.ts", join(gitWorkspace.path, "alias.ts"));
  git(gitWorkspace.path, ["add", "--", "alias.ts"]);
  const linked = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(linked.outOfScope).toEqual(["alias.ts"]);
  expect(readlinkSync(join(gitWorkspace.path, "alias.ts"))).toBe("src/app.ts");
  expect(git(path, ["ls-tree", linked.sha, "alias.ts"])).toContain("120000");
  symlinkSync(outside, join(gitWorkspace.path, "src/escape"));
  git(gitWorkspace.path, ["add", "--", "src/escape"]);
  expect(() => captureCandidate(gitWorkspace, ["src"])).toThrow(/escapes the workspace/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(linked.sha);
  git(gitWorkspace.path, ["reset", "HEAD", "--", "src/escape"]);
  rmSync(join(gitWorkspace.path, "src/escape"));
  symlinkSync("../outside.txt", join(gitWorkspace.path, "relative-escape"));
  git(gitWorkspace.path, ["add", "--", "relative-escape"]);
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/escapes the workspace/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(linked.sha);
  git(gitWorkspace.path, ["reset", "HEAD", "--", "relative-escape"]);
  rmSync(join(gitWorkspace.path, "relative-escape"));
  symlinkSync(".git/caissa/run.json", join(gitWorkspace.path, "coord-link"));
  git(gitWorkspace.path, ["add", "--", "coord-link"]);
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/escapes the workspace/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(linked.sha);
  git(gitWorkspace.path, ["reset", "HEAD", "--", "coord-link"]);
  rmSync(join(gitWorkspace.path, "coord-link"));
  symlinkSync(outside, join(gitWorkspace.path, "landed-link"));
  git(gitWorkspace.path, ["add", "--", "landed-link"]);
  commit(gitWorkspace.path, "worker escaped");
  const escaped = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/escapes the workspace/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(escaped);
});

test("an unresolved merge is not staged around an outside tracked edit", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const before = captureCandidate(gitWorkspace, ["src/app.ts"]);
  writeFileSync(join(path, "src/app.ts"), "export const app = 3;\n");
  git(path, ["add", "src/app.ts"]);
  commit(path, "target");
  const target = git(path, ["rev-parse", "HEAD"]);
  const merging = Bun.spawnSync(["git", "-C", gitWorkspace.path, "merge", "--no-edit", target], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  expect(merging.exitCode).toBe(1);
  writeFileSync(join(gitWorkspace.path, "obsolete.md"), "during merge\n");
  expect(() => captureCandidate(gitWorkspace, ["src/app.ts"])).toThrow(/Unmerged paths remain: src\/app\.ts/);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(before.sha);
  expect(existsSync(git(gitWorkspace.path, ["rev-parse", "--git-path", "MERGE_HEAD"]))).toBe(true);
  expect(git(gitWorkspace.path, ["diff", "--name-only", "--diff-filter=U"])).toBe("src/app.ts");
  expect(git(gitWorkspace.path, ["diff", "--cached", "--name-only"])).not.toContain("obsolete.md");
});

test("checkout is detached at the SHA without env, and removal cleans staged secrets without --force", () => {
  const path = project();
  const before = config(path);
  writeFileSync(join(path, ".env.test"), "SECRET_TOKEN=fixture-secret-9382\n");
  const sha = git(path, ["rev-parse", "HEAD"]);
  const checkout = createCheckout(path, sha);
  created.push(checkout);
  expect(git(checkout, ["rev-parse", "HEAD"])).toBe(sha);
  expect(git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  expect(existsSync(join(checkout, ".env.test"))).toBe(false);
  assertCleanCheckout(checkout, sha);
  writeFileSync(join(checkout, ".env.test"), "SECRET_TOKEN=fixture-secret-9382\n");
  git(checkout, ["add", "-f", ".env.test"]);
  writeFileSync(join(checkout, "src/app.ts"), "mutated\n");
  mkdirSync(join(checkout, "node_modules"));
  writeFileSync(join(checkout, "node_modules/pkg.txt"), "dep\n");
  writeFileSync(join(checkout, "check-write.txt"), "ephemeral\n");
  expect(() => assertCleanCheckout(checkout, sha)).toThrow(/clean/);
  removeCheckout(checkout);
  created.pop();
  expect(existsSync(checkout)).toBe(false);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(sha);
  expect(config(path)).toBe(before);
  expect(() => removeCheckout(path)).toThrow(/main worktree/);
});

test("setup clones node_modules independently and copies local env", async () => {
  const path = project();
  const before = config(path);
  mkdirSync(join(path, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules/pkg/file.txt"), "original\n");
  writeFileSync(join(path, ".env.test"), "DATABASE_URL=./fixture-test.sqlite\nSECRET_TOKEN=fixture-secret-9382\n");
  mkdirSync(join(path, "nested"));
  writeFileSync(join(path, "nested/.ENV.local"), "LOCAL=kept-local-value\n");
  const state = join(jobStateRoot(path), "job");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, ".env"), "STATE=state-secret-value\n");
  const gitWorkspace = workspace(path);
  const evidence = join(state, "evidence");
  const script = join(path, "print-env.ts");
  writeFileSync(script, `console.log(await Bun.file(".env.test").text()); console.log(await Bun.file("nested/.ENV.local").text());\n`);
  const report = await setupWorkspace(path, gitWorkspace.path, { setup: { argv: [process.execPath, script], timeoutMs: 5000 } }, evidence, "worker");
  expect(report.method).toMatch(/^clone-(cow|copy)$/);
  expect(report.temperature).toBe("warm");
  expect(JSON.parse(readFileSync(join(evidence, "setup-worker.json"), "utf8")).method).toBe(report.method);
  writeFileSync(join(gitWorkspace.path, "node_modules/pkg/file.txt"), "changed-in-clone\n");
  expect(readFileSync(join(path, "node_modules/pkg/file.txt"), "utf8")).toBe("original\n");
  expect(lstatSync(join(gitWorkspace.path, ".env.test")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(gitWorkspace.path, ".env.test"), "utf8")).toContain("fixture-secret-9382");
  expect(readFileSync(join(gitWorkspace.path, "nested/.ENV.local"), "utf8")).toContain("kept-local-value");
  expect(config(path)).toBe(before);
});

test("failed clonefile copy removes only the partial node_modules before the real copy", async () => {
  const path = project();
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const realCp = Bun.which("cp", { PATH: originalPath })!;
  writeFileSync(join(bin, "cp"), `#!/bin/sh\nif [ "$1" = "-cR" ] || [ "$1" = "--reflink=always" ]; then mkdir -p "$3"; echo partial > "$3/partial.txt"; exit 1; fi\nexec ${JSON.stringify(realCp)} "$@"\n`);
  chmodSync(join(bin, "cp"), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
  mkdirSync(join(path, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules/pkg/file.txt"), "payload\n");
  const gitWorkspace = workspace(path);
  const report = await setupWorkspace(path, gitWorkspace.path, {}, join(root, "evidence"), "worker");
  expect(report.method).toBe("clone-copy");
  expect(existsSync(join(gitWorkspace.path, "node_modules/partial.txt"))).toBe(false);
  expect(existsSync(join(gitWorkspace.path, "node_modules/node_modules"))).toBe(false);
  expect(readFileSync(join(gitWorkspace.path, "node_modules/pkg/file.txt"), "utf8")).toBe("payload\n");
});

test("a full copy that does not fit on the disk is refused with the prune hint", async () => {
  const path = project();
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const realCp = Bun.which("cp", { PATH: originalPath })!;
  writeFileSync(join(bin, "cp"), `#!/bin/sh\nif [ "$1" = "-cR" ] || [ "$1" = "--reflink=always" ]; then exit 1; fi\nexec ${JSON.stringify(realCp)} "$@"\n`);
  writeFileSync(join(bin, "du"), `#!/bin/sh\necho "999999999999 $2"\n`);
  chmodSync(join(bin, "cp"), 0o755);
  chmodSync(join(bin, "du"), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
  mkdirSync(join(path, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules/pkg/file.txt"), "payload\n");
  const gitWorkspace = workspace(path);
  await expect(setupWorkspace(path, gitWorkspace.path, {}, join(root, "evidence"), "worker")).rejects.toThrow(/Za mało miejsca.*caissa prune/);
  expect(existsSync(join(gitWorkspace.path, "node_modules"))).toBe(false);
});

test("missing node_modules installs from the lockfile without a second clone, and no lockfile is none", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const calls = join(root, "calls.txt");
  for (const name of ["bun", "npm", "pnpm", "yarn"]) {
    writeFileSync(join(bin, name), `#!${process.execPath}\nconst fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(1).join(" ") + "\\n"); fs.mkdirSync("node_modules", { recursive: true });\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${originalPath}`;
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  mkdirSync(target);
  writeFileSync(join(target, "bun.lock"), "{}\n");
  const evidence = join(root, "evidence");
  const report = await setupWorkspace(source, target, {}, evidence, "checks-0");
  expect(report.method).toBe("install");
  expect(report.temperature).toBe("cold");
  expect(readFileSync(calls, "utf8")).toContain("install --frozen-lockfile");
  expect(JSON.parse(readFileSync(join(evidence, "setup-checks-0.json"), "utf8")).method).toBe("install");
  rmSync(join(target, "node_modules"), { recursive: true });
  rmSync(join(target, "bun.lock"));
  writeFileSync(calls, "");
  const none = await setupWorkspace(source, target, {}, evidence, "checks-1");
  expect(none.method).toBe("none");
  expect(none.temperature).toBe("warm");
  expect(readFileSync(calls, "utf8")).toBe("");
});

// S-15 channel-videos: the candidate's package-lock.json added mediabunny, and the warm clone from the project lacked it.
test("a candidate lockfile that differs from the project installs on top of the warm clone; the same lockfile does not", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-ws-"));
  roots.push(root);
  const bin = join(root, "bin"), calls = join(root, "calls.txt");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  chmodSync(join(bin, "npm"), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
  const source = join(root, "source"), target = join(root, "target"), evidence = join(root, "evidence");
  mkdirSync(join(source, "node_modules/astro"), { recursive: true });
  mkdirSync(target);
  writeFileSync(join(source, "package-lock.json"), '{"packages":{"node_modules/astro":{}}}\n');
  writeFileSync(join(target, "package-lock.json"), '{"packages":{"node_modules/astro":{}}}\n');
  const same = await setupWorkspace(source, target, {}, evidence, "checks-0");
  expect([same.method, same.temperature, existsSync(calls)]).toEqual([expect.stringMatching(/^clone-(cow|copy)$/), "warm", false]);
  rmSync(join(target, "node_modules"), { recursive: true });
  writeFileSync(join(target, "package-lock.json"), '{"packages":{"node_modules/astro":{},"node_modules/mediabunny":{}}}\n');
  const changed = await setupWorkspace(source, target, {}, evidence, "checks-1");
  expect([changed.method, changed.temperature, changed.exit]).toEqual(["clone-install", "warm", 0]);
  expect(readFileSync(calls, "utf8")).toBe("ci\n");
  expect(existsSync(join(target, "node_modules/astro"))).toBe(true);
});

test("tracked nested lockfile clones node_modules from a worktree without install", async () => {
  const path = project();
  const scratch = join(path, "..");
  mkdirSync(join(path, "fixtures/zadania"), { recursive: true });
  writeFileSync(join(path, "fixtures/zadania/bun.lock"), "{}\n");
  mkdirSync(join(path, "packages/lib"), { recursive: true });
  writeFileSync(join(path, "packages/lib/bun.lock"), "{}\n");
  git(path, ["add", "fixtures/zadania/bun.lock", "packages/lib/bun.lock"]);
  commit(path, "nested locks");
  const source = workspace(path);
  mkdirSync(join(source.path, "fixtures/zadania/node_modules/pkg"), { recursive: true });
  writeFileSync(join(source.path, "fixtures/zadania/node_modules/pkg/file.txt"), "nested-original\n");
  symlinkSync(join(source.path, "fixtures/zadania/node_modules"), join(source.path, "packages/lib/node_modules"));
  const target = createCheckout(path, source.startSha, "nested");
  created.push(target);
  const calls = failingInstall(scratch);
  const evidence = join(scratch, "evidence");
  const report = await setupWorkspace(source.path, target, {}, evidence, "checks-0");
  expect(report.method).toBe("none");
  expect(report.temperature).toBe("warm");
  expect(existsSync(join(target, "node_modules"))).toBe(false);
  expect(report.nested?.map((item) => item.path)).toEqual(["fixtures/zadania", "packages/lib"]);
  expect(report.nested?.every((item) => /^clone-(cow|copy)$/.test(item.method))).toBe(true);
  expect(JSON.parse(readFileSync(join(evidence, "setup-checks-0.json"), "utf8")).nested).toEqual(report.nested);
  expect(readFileSync(calls, "utf8")).toBe("");
  const sourceFile = join(source.path, "fixtures/zadania/node_modules/pkg/file.txt");
  const targetFile = join(target, "fixtures/zadania/node_modules/pkg/file.txt");
  const sharedClone = join(target, "packages/lib/node_modules/pkg/file.txt");
  expect(lstatSync(join(target, "fixtures/zadania/node_modules")).isSymbolicLink()).toBe(false);
  expect(lstatSync(join(target, "packages/lib/node_modules")).isSymbolicLink()).toBe(false);
  expect(lstatSync(targetFile).ino).not.toBe(lstatSync(sourceFile).ino);
  expect(lstatSync(sharedClone).ino).not.toBe(lstatSync(sourceFile).ino);
  writeFileSync(targetFile, "changed-in-clone\n");
  writeFileSync(sharedClone, "changed-shared-clone\n");
  expect(readFileSync(sourceFile, "utf8")).toBe("nested-original\n");
  expect(lstatSync(join(source.path, "packages/lib/node_modules")).isSymbolicLink()).toBe(true);
});

test("nested lockfile without node_modules does not install, and an untracked lockfile is ignored", async () => {
  const path = project();
  const scratch = join(path, "..");
  mkdirSync(join(path, "pkg"), { recursive: true });
  writeFileSync(join(path, "pkg/package-lock.json"), "{}\n");
  git(path, ["add", "pkg/package-lock.json"]);
  commit(path, "nested lock without modules");
  const source = workspace(path);
  mkdirSync(join(source.path, "scratch"), { recursive: true });
  writeFileSync(join(source.path, "scratch/bun.lock"), "{}\n");
  mkdirSync(join(source.path, "scratch/node_modules/pkg"), { recursive: true });
  writeFileSync(join(source.path, "scratch/node_modules/pkg/file.txt"), "untracked\n");
  const target = createCheckout(path, source.startSha, "bare");
  created.push(target);
  const calls = failingInstall(scratch);
  const report = await setupWorkspace(source.path, target, {}, join(scratch, "evidence"), "checks-1");
  expect(report.method).toBe("none");
  expect(report.temperature).toBe("warm");
  expect(report.nested).toBeUndefined();
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(existsSync(join(target, "pkg/node_modules"))).toBe(false);
  expect(existsSync(join(target, "scratch/node_modules"))).toBe(false);
});

test("a nested lockfile absent from the target checkout is not cloned or installed", async () => {
  const path = project();
  const scratch = join(path, "..");
  const sha = git(path, ["rev-parse", "HEAD"]);
  const target = createCheckout(path, sha, "old");
  created.push(target);
  mkdirSync(join(path, "extra"), { recursive: true });
  writeFileSync(join(path, "extra/yarn.lock"), "# lock\n");
  git(path, ["add", "extra/yarn.lock"]);
  commit(path, "source-only lock");
  mkdirSync(join(path, "extra/node_modules/pkg"), { recursive: true });
  writeFileSync(join(path, "extra/node_modules/pkg/file.txt"), "later\n");
  const calls = failingInstall(scratch);
  const report = await setupWorkspace(path, target, {}, join(scratch, "evidence"), "checks-2");
  expect(report.method).toBe("none");
  expect(report.nested).toBeUndefined();
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(existsSync(join(target, "extra/node_modules"))).toBe(false);
  expect(readFileSync(join(path, "extra/node_modules/pkg/file.txt"), "utf8")).toBe("later\n");
});

test("nested node_modules and parent symlinks outside the project are refused", async () => {
  const path = project();
  const scratch = join(path, "..");
  mkdirSync(join(path, "fixtures/zadania"), { recursive: true });
  writeFileSync(join(path, "fixtures/zadania/bun.lock"), "{}\n");
  mkdirSync(join(path, "linked/app"), { recursive: true });
  writeFileSync(join(path, "linked/app/bun.lock"), "{}\n");
  git(path, ["add", "fixtures/zadania/bun.lock", "linked/app/bun.lock"]);
  commit(path, "locks");
  const source = workspace(path);
  const outside = join(scratch, "outside");
  mkdirSync(join(outside, "pkg"), { recursive: true });
  writeFileSync(join(outside, "pkg/file.txt"), "escaped\n");
  symlinkSync(outside, join(source.path, "fixtures/zadania/node_modules"));
  const target = createCheckout(path, source.startSha, "escape");
  created.push(target);
  const calls = failingInstall(scratch);
  const evidence = join(scratch, "evidence");
  await expect(setupWorkspace(source.path, target, {}, evidence, "checks-3")).rejects.toThrow(/node_modules symlink escapes the project/);
  const blocked = JSON.parse(readFileSync(join(evidence, "setup-checks-3.json"), "utf8"));
  expect(blocked.status).toBe("blocked");
  expect(blocked.method).toBe("none");
  expect(blocked.exit).toBeNull();
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(existsSync(join(target, "fixtures/zadania/node_modules"))).toBe(false);
  expect(readFileSync(join(outside, "pkg/file.txt"), "utf8")).toBe("escaped\n");
  rmSync(join(source.path, "fixtures/zadania/node_modules"));
  mkdirSync(join(source.path, "fixtures/zadania/node_modules/pkg"), { recursive: true });
  writeFileSync(join(source.path, "fixtures/zadania/node_modules/pkg/file.txt"), "source\n");
  symlinkSync(outside, join(target, "fixtures/zadania/node_modules"));
  await expect(setupWorkspace(source.path, target, {}, evidence, "target-escape")).rejects.toThrow(/outside the workspace/);
  expect(readFileSync(join(outside, "pkg/file.txt"), "utf8")).toBe("escaped\n");
  expect(readFileSync(calls, "utf8")).toBe("");
  rmSync(join(target, "fixtures/zadania/node_modules"));
  rmSync(join(source.path, "fixtures/zadania/node_modules"), { recursive: true });
  const parentOutside = join(scratch, "parent-outside");
  mkdirSync(join(parentOutside, "app/node_modules/pkg"), { recursive: true });
  writeFileSync(join(parentOutside, "app/node_modules/pkg/file.txt"), "parent-escaped\n");
  rmSync(join(source.path, "linked"), { recursive: true });
  symlinkSync(parentOutside, join(source.path, "linked"));
  const later = createCheckout(path, source.startSha, "parent");
  created.push(later);
  await expect(setupWorkspace(source.path, later, {}, evidence, "checks-4")).rejects.toThrow(/node_modules symlink escapes the project/);
  expect(JSON.parse(readFileSync(join(evidence, "setup-checks-4.json"), "utf8")).status).toBe("blocked");
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(existsSync(join(later, "linked/app/node_modules"))).toBe(false);
  expect(readFileSync(join(parentOutside, "app/node_modules/pkg/file.txt"), "utf8")).toBe("parent-escaped\n");
});




// The child must outlive runProcess's real kill timer. Fake timers do not stop that process group.
test("an internal env symlink is skipped and setup timeout is reported", async () => {
  const path = project();
  writeFileSync(join(path, ".env"), "API_KEY=timeout-secret-4421\nDB_DATABASE=laravel\n");
  writeFileSync(join(path, ".envrc"), "export TOKEN=envrc-token-9\nexport SESSION_DRIVER=database\n");
  writeFileSync(join(path, "config.env"), "INTERNAL=ok-value-4421\n");
  symlinkSync("config.env", join(path, ".env.test"));
  const gitWorkspace = workspace(path);
  const evidence = join(jobStateRoot(path), "job/evidence");
  mkdirSync(evidence, { recursive: true });
  const script = join(path, "slow.ts");
  // Exercise the real subprocess timeout; parent fake timers cannot stop a separate OS process.
  writeFileSync(script, "console.log(await Bun.file('.env').text()); console.log(await Bun.file('.envrc').text()); await Bun.sleep(5000);\n");
  await expect(setupWorkspace(path, gitWorkspace.path, { setup: { argv: [process.execPath, script], timeoutMs: 300 } }, evidence, "worker")).rejects.toThrow(/timeout/);
  expect(existsSync(join(gitWorkspace.path, ".env.test"))).toBe(false);
  expect(readFileSync(join(gitWorkspace.path, ".env"), "utf8")).toContain("timeout-secret-4421");
  expect(readFileSync(join(gitWorkspace.path, ".envrc"), "utf8")).toContain("envrc-token-9");
  expect(JSON.parse(readFileSync(join(evidence, "setup-worker.json"), "utf8")).method).toMatch(/clone-|none/);
});

test("task cleanup removes uncommitted artifacts but never env paths or committed source", () => {
  const worker = workspace();
  writeFileSync(join(worker.path,"src/app.ts"),"export const app = 2;\n");
  git(worker.path,["add","src/app.ts"]); commit(worker.path,"source");
  mkdirSync(join(worker.path,".verification/cache"),{recursive:true});
  writeFileSync(join(worker.path,".verification/cache/data"),"cache");
  mkdirSync(join(worker.path,".verification/cache/node_modules/pkg"),{recursive:true});
  writeFileSync(join(worker.path,".verification/cache/node_modules/pkg/data"),"ignored temp cache");
  mkdirSync(join(worker.path,"node_modules/pkg"),{recursive:true});
  writeFileSync(join(worker.path,"node_modules/pkg/data"),"installed dependency");
  writeFileSync(join(worker.path,".verification/.env.test"),"private fixture");
  writeFileSync(join(worker.path,"new-source.ts"),"not committed");
  const evidence = join(worker.path,"../cleanup.json");
  removeUntracked(worker,evidence);
  expect(existsSync(join(worker.path,".verification/cache"))).toBe(false);
  expect(existsSync(join(worker.path,"new-source.ts"))).toBe(false);
  expect(readFileSync(join(worker.path,"node_modules/pkg/data"),"utf8")).toBe("installed dependency");
  expect(readFileSync(join(worker.path,".verification/.env.test"),"utf8")).toBe("private fixture");
  const result = captureCandidate(worker,["src/app.ts"]);
  expect(git(worker.path,["show",`${result.sha}:src/app.ts`])).toBe("export const app = 2;");
  expect(JSON.parse(readFileSync(evidence,"utf8")).removed).toContain(".verification/cache/data");
  rmSync(evidence);
});

test("task cleanup keeps new source inside outputs for the candidate and still removes the rest", () => {
  const worker = workspace();
  mkdirSync(join(worker.path,"src/fresh/node_modules/pkg"),{recursive:true});
  writeFileSync(join(worker.path,"src/fresh/new.ts"),"export const fresh = 1;\n");
  writeFileSync(join(worker.path,"src/fresh/node_modules/pkg/data"),"ignored");
  writeFileSync(join(worker.path,"src/.gitignore"),"!.env.local\n");
  writeFileSync(join(worker.path,"src/.env.local"),"TOKEN=secret-9\n");
  symlinkSync(join(worker.path,"../outside.txt"),join(worker.path,"src/escape"));
  mkdirSync(join(worker.path,"coverage"));
  writeFileSync(join(worker.path,"coverage/x"),"coverage");
  writeFileSync(join(worker.path,".DS_Store"),"finder");
  const evidence = join(worker.path,"../cleanup.json");
  expect(removeUntracked(worker,evidence,["src"])).toEqual(["src/.gitignore","src/fresh/new.ts"]);
  const cleanup = JSON.parse(readFileSync(evidence,"utf8"));
  expect(cleanup.committed).toEqual(["src/.gitignore","src/fresh/new.ts"]);
  expect(cleanup.removed).toEqual(expect.arrayContaining([".DS_Store","coverage/x","src/escape","src/fresh/node_modules/pkg/data"]));
  const result = captureCandidate(worker,["src"]);
  const tree = git(worker.path,["ls-tree","-r","--name-only",result.sha]).split("\n");
  expect(tree).toEqual(expect.arrayContaining(["src/fresh/new.ts","src/.gitignore"]));
  expect(tree.some(path => path.includes(".env") || path.includes("coverage") || path.includes(".DS_Store") || path.includes("node_modules") || path.endsWith("escape"))).toBe(false);
  expect(readFileSync(join(worker.path,"src/.env.local"),"utf8")).toContain("secret-9");
  rmSync(evidence);
});
