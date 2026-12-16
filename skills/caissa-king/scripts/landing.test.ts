import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertTargetHead, captureCandidate, catchupTarget, createCheckout, createWorkspace, inspectGit, landCandidate, landLockWaitMs, removeCheckout, revertArgs, targetHead, withLandLock } from "./workspace.ts";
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
  const root = mkdtempSync(join(tmpdir(), "caissa-land-"));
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

test("createWorkspace starts at the saved base after the target advances, and a foreign branch blocks landing", () => {
  const path = project();
  const base = inspectGit(path, "job");
  writeFileSync(join(path, "src/app.ts"), "export const app = 9;\n");
  git(path, ["add", "src/app.ts"]);
  commit(path, "target advanced before run");
  const advanced = git(path, ["rev-parse", "HEAD"]);
  const gitWorkspace = createWorkspace(path, "job", base);
  created.push(gitWorkspace.path);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(base.baseSha);
  expect(advanced).not.toBe(base.baseSha);
  expect(gitWorkspace.baseBranch).toBe("main");
  expect(gitWorkspace.startSha).toBe(base.baseSha);
  git(path, ["checkout", "-b", "foreign"]);
  expect(() => landCandidate(path, gitWorkspace, base.baseSha, base.baseSha)).toThrow(/target-branch: foreign/);
  expect(git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("foreign");
  expect(git(path, ["rev-parse", "refs/heads/main"])).toBe(advanced);
});

test("targetHead reads the branch ref when HEAD is detached or on another branch", () => {
  const path = project();
  const main = git(path, ["rev-parse", "HEAD"]);
  git(path, ["checkout", "--detach"]);
  expect(targetHead(path, "main")).toBe(main);
  git(path, ["checkout", "-b", "other"]);
  writeFileSync(join(path, "src/app.ts"), "export const app = 3;\n");
  git(path, ["add", "src/app.ts"]);
  commit(path, "other");
  expect(targetHead(path, "main")).toBe(main);
  expect(targetHead(path, "other")).toBe(git(path, ["rev-parse", "HEAD"]));
  expect(() => targetHead(path, "--all")).toThrow(/Unsafe branch/);
  expect(() => targetHead(path, "main..other")).toThrow(/Unsafe branch/);
});

test("catchup merges the current target ref without touching it, and landing fast-forwards only that commit", async () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(path, "notes.md"), "from target\n");
  git(path, ["add", "notes.md"]);
  commit(path, "target note");
  const target = git(path, ["rev-parse", "HEAD"]);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const captured = captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(caught.expectedHead).toBe(target);
  expect(caught.sha).not.toBe(captured.sha);
  expect(git(path, ["merge-base", "--is-ancestor", target, caught.sha])).toBe("");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(target);
  expect(git(path, ["rev-parse", "refs/heads/main"])).toBe(target);
  expect(git(gitWorkspace.path, ["rev-parse", `${caught.sha}^2`])).toBe(target);
  expect(revertArgs(path, caught.sha, target)).toEqual(["revert", "-m", "2", caught.sha]);
  expect(revertArgs(path, captured.sha, gitWorkspace.baseSha)).toEqual(["revert", captured.sha]);
  const landed = landCandidate(path, gitWorkspace, target, caught.sha);
  expect(landed).toEqual({ status: "landed", sha: caught.sha });
  expect(git(path, ["rev-parse", "HEAD"])).toBe(caught.sha);
  expect(git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  assertTargetHead(path, gitWorkspace, caught.sha);
  assertTargetHead(path, gitWorkspace, target);
  git(path, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...revertArgs(path, caught.sha, target), "--no-edit"]);
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe("export const app = 1;\n");
  expect(readFileSync(join(path, "notes.md"), "utf8")).toBe("from target\n");
});

test("a merge conflict aborts and leaves the target and job untouched, also when regenerating the generated file fails", async () => {
  for (const regenerating of [false, true]) {
    const path = project();
    const gitWorkspace = workspace(path);
    writeFileSync(join(path, "src/app.ts"), "export const app = 4;\n");
    git(path, ["add", "src/app.ts"]);
    commit(path, "target edit");
    const target = git(path, ["rev-parse", "HEAD"]);
    writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 5;\n");
    const captured = captureCandidate(gitWorkspace, ["src/app.ts"]);
    const caught = regenerating ? catchupTarget(path, gitWorkspace, ["src/app.ts"], async () => undefined) : catchupTarget(path, gitWorkspace);
    await expect(caught).rejects.toThrow(/merge-conflict: src\/app\.ts/);
    expect(git(gitWorkspace.path, ["rev-parse", "HEAD"])).toBe(captured.sha);
    expect(git(path, ["rev-parse", "HEAD"])).toBe(target);
    expect(git(path, ["rev-parse", "refs/heads/main"])).toBe(target);
    expect(git(gitWorkspace.path, ["status", "--porcelain"])).toBe("");
    expect(Bun.spawnSync(["git", "-C", gitWorkspace.path, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { env: { ...process.env } }).exitCode).not.toBe(0);
  }
});

test("unrelated dirty porcelain does not block landing, while a missing ancestor and a moved target still do", async () => {
  const path = project();
  writeFileSync(join(path, "dirty-at-go.md"), "seen\n");
  const gitWorkspace = workspace(path);
  expect(gitWorkspace.sourceStatus).toContain("dirty-at-go.md");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toEqual({ status: "landed", sha: caught.sha });
  expect(readFileSync(join(path, "dirty-at-go.md"), "utf8")).toBe("seen\n");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(caught.sha);
  writeFileSync(join(path, "src/app.ts"), "player wip\n");
  expect(landCandidate(path, gitWorkspace, caught.expectedHead, caught.sha)).toEqual({ status: "landed", sha: caught.sha });
  expect(readFileSync(join(path, "src/app.ts"), "utf8")).toBe("player wip\n");

  const clean = project();
  const cleanWorkspace = workspace(clean);
  writeFileSync(join(cleanWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(cleanWorkspace, ["src/app.ts"]);
  const ready = await catchupTarget(clean, cleanWorkspace);
  writeFileSync(join(clean, "notes.md"), "later\n");
  expect(landCandidate(clean, cleanWorkspace, ready.expectedHead, ready.sha)).toEqual({ status: "landed", sha: ready.sha });
  expect(readFileSync(join(clean, "notes.md"), "utf8")).toBe("later\n");
  expect(git(clean, ["rev-parse", "HEAD"])).toBe(ready.sha);
  git(clean, ["reset", "--keep", ready.expectedHead]);
  expect(git(clean, ["rev-parse", "HEAD"])).toBe(ready.expectedHead);
  git(clean, ["checkout", "--orphan", "side"]);
  writeFileSync(join(clean, "other.txt"), "no\n");
  git(clean, ["add", "other.txt"]);
  commit(clean, "unrelated");
  const foreign = git(clean, ["rev-parse", "HEAD"]);
  git(clean, ["checkout", "main"]);
  rmSync(join(clean, "other.txt"), { force: true });
  expect(() => landCandidate(clean, cleanWorkspace, ready.expectedHead, foreign)).toThrow(/does not contain expected HEAD/);
  expect(git(clean, ["rev-parse", "HEAD"])).toBe(ready.expectedHead);
  expect(git(clean, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  writeFileSync(join(clean, "src/app.ts"), "moved\n");
  git(clean, ["add", "src/app.ts"]);
  commit(clean, "after freeze");
  const moved = git(clean, ["rev-parse", "HEAD"]);
  expect(landCandidate(clean, cleanWorkspace, ready.expectedHead, ready.sha)).toEqual({ status: "target-moved", head: moved });
  expect(git(clean, ["rev-parse", "HEAD"])).toBe(moved);
});


test("ignored files outside changed paths do not block landing, even in the same directory", () => {
  const path = project();
  writeFileSync(join(path, ".gitignore"), "cache/\n");
  git(path, ["add", ".gitignore"]);
  commit(path, "ignore cache");
  const gitWorkspace = workspace(path);
  mkdirSync(join(gitWorkspace.path, "cache"));
  writeFileSync(join(gitWorkspace.path, "cache/app.ts"), "FROM CANDIDATE\n");
  git(gitWorkspace.path, ["add", "-f", "--", "cache/app.ts"]);
  commit(gitWorkspace.path, "add candidate file in cache");
  const candidate = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  mkdirSync(join(path, "cache"));
  writeFileSync(join(path, "cache/notes.local"), "USER LOCAL\n");
  expect(landCandidate(path, gitWorkspace, gitWorkspace.baseSha, candidate)).toEqual({ status: "landed", sha: candidate });
  expect(git(path, ["rev-parse", "HEAD"])).toBe(candidate);
  expect(readFileSync(join(path, "cache/notes.local"), "utf8")).toBe("USER LOCAL\n");
  expect(readFileSync(join(path, "cache/app.ts"), "utf8")).toBe("FROM CANDIDATE\n");
});

test("advancing startSha keeps target-owned catchup files out of the next worker capture", async () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(path, "notes.md"), "target owned\n");
  git(path, ["add", "notes.md"]);
  commit(path, "outside outputs");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(git(path, ["ls-tree", "-r", "--name-only", caught.sha])).toContain("notes.md");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 3;\n");
  expect(captureCandidate(gitWorkspace, ["src/app.ts"]).outOfScope).toEqual(["notes.md"]);
  gitWorkspace.startSha = caught.sha;
  const corrected = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(corrected.outOfScope).toEqual([]);
  expect(git(gitWorkspace.path, ["merge-base", "--is-ancestor", caught.sha, corrected.sha])).toBe("");
  expect(git(path, ["show", `${corrected.sha}:src/app.ts`])).toContain("app = 3");
});

test("incoming environment history is refused at the landing boundary", async () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(path, ".env"), "SECRET=later\n");
  git(path, ["add", "-f", ".env"]);
  commit(path, "track secret");
  const target = git(path, ["rev-parse", "HEAD"]);
  const candidate = await catchupTarget(path, gitWorkspace);
  expect(() => landCandidate(path, gitWorkspace, candidate.expectedHead, candidate.sha)).toThrow(/environment file/i);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(target);
});

test("revert selects the ancestor parent when expectedHead is not the direct parent", async () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(path, "notes.md"), "one\n");
  git(path, ["add", "notes.md"]);
  commit(path, "expected");
  const expected = git(path, ["rev-parse", "HEAD"]);
  writeFileSync(join(path, "notes.md"), "two\n");
  git(path, ["add", "notes.md"]);
  commit(path, "child of expected");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  captureCandidate(gitWorkspace, ["src/app.ts"]);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(git(path, ["rev-parse", `${caught.sha}^2`])).not.toBe(expected);
  expect(revertArgs(path, caught.sha, expected)).toEqual(["revert", "-m", "2", caught.sha]);
});

test("two asynchronous land locks share the worktree git dir and do not steal an occupied lock", async () => {
  const path = project();
  const sha = git(path, ["rev-parse", "HEAD"]);
  const checkout = createCheckout(path, sha);
  created.push(checkout);
  let release!: () => void;
  let mark!: () => void;
  const ready = new Promise<void>((resolve) => { mark = resolve; });
  const first = withLandLock(checkout, () => new Promise<string>((resolve) => {
    mark();
    release = () => resolve("first");
  }));
  await ready;
  const common = commonDir(path);
  const lock = join(common, "land.lock");
  expect(existsSync(lock)).toBe(true);
  expect(common).not.toBe(checkout);
  expect(existsSync(join(checkout, ".git", "land.lock"))).toBe(false);
  const saved = readFileSync(lock, "utf8");
  const started = saved.trim().split(/\s+/)[2]!;
  expect(Number.isFinite(Date.parse(started))).toBe(true);
  let problem = "";
  try { await withLandLock(path, async () => "second"); }
  catch (error) { problem = (error as Error).message; }
  expect(problem).toStartWith("land-locked:");
  expect(problem).toContain(realpathSync(lock));
  expect(problem).toContain(`PID ${process.pid}`);
  expect(problem).toContain(`czas ${started}`);
  expect(readFileSync(lock, "utf8")).toBe(saved);
  release();
  expect(await first).toBe("first");
  expect(existsSync(lock)).toBe(false);
  expect(await withLandLock(path, async () => "third")).toBe("third");
  writeFileSync(lock, "other\n");
  await expect(withLandLock(checkout, async () => "stolen")).rejects.toThrow("land-locked");
  expect(readFileSync(lock, "utf8")).toBe("other\n");
  rmSync(lock);
  await expect(withLandLock(path, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  expect(existsSync(lock)).toBe(false);
}, 20000);

test("assertTargetHead accepts a later target commit and still rejects a SHA that is not in HEAD", () => {
  const path = project();
  const gitWorkspace = workspace(path);
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 2;\n");
  const captured = captureCandidate(gitWorkspace, ["src/app.ts"]);
  expect(git(path, ["log", "-1", "--format=%an <%ae>", captured.sha])).toBe("Caissa <caissa@localhost>");
  git(path, ["merge", "--ff-only", captured.sha]);
  writeFileSync(join(path, "later.txt"), "later\n");
  git(path, ["add", "later.txt"]);
  commit(path, "later");
  assertTargetHead(path, gitWorkspace, captured.sha);
  const tree = git(path, ["rev-parse", "HEAD^{tree}"]);
  const missing = git(path, ["commit-tree", tree, "-m", "not in target"]);
  expect(() => assertTargetHead(path, gitWorkspace, missing)).toThrow(/not/);
  expect(git(path, ["rev-parse", "HEAD"])).not.toBe(captured.sha);
});

test("a second landing waits for the lock and then takes target-moved, not land-locked", async () => {
  const path = project();
  const base = inspectGit(path, "one");
  const first = createWorkspace(path, "one", base);
  const second = createWorkspace(path, "two", base);
  created.push(first.path, second.path);
  writeFileSync(join(first.path, "src/app.ts"), "export const app = 2;\n");
  git(first.path, ["add", "src/app.ts"]);
  commit(first.path, "first candidate");
  const shaA = git(first.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(second.path, "src/app.ts"), "export const app = 3;\n");
  git(second.path, ["add", "src/app.ts"]);
  commit(second.path, "second candidate");
  const shaB = git(second.path, ["rev-parse", "HEAD"]);
  let release!: () => void;
  let mark!: () => void;
  const ready = new Promise<void>((resolve) => { mark = resolve; });
  // Order of events plus the lock wait alone: the second landing's own git calls are not timed (slow fsync under load).
  const events: string[] = [];
  let releasedAt = 0, acquiredAt = 0;
  const held = withLandLock(path, async () => {
    mark();
    expect(landCandidate(path, first, base.baseSha, shaA)).toEqual({ status: "landed", sha: shaA });
    events.push("first-landed");
    await new Promise<void>((resolve) => { release = resolve; });
    return "first";
  });
  await ready;
  const other = withLandLock(path, () => {
    acquiredAt = Date.now();
    events.push("second-acquired");
    return landCandidate(path, second, base.baseSha, shaB);
  });
  events.push("release");
  releasedAt = Date.now();
  release();
  await expect(other).resolves.toEqual({ status: "target-moved", head: shaA });
  expect(await held).toBe("first");
  expect(events).toEqual(["first-landed", "release", "second-acquired"]);
  expect(acquiredAt - releasedAt).toBeLessThan(landLockWaitMs);
}, 20000);

test("a lock still held after landLockWaitMs refuses with the same land-locked message", async () => {
  const path = project();
  let release!: () => void;
  let mark!: () => void;
  const ready = new Promise<void>((resolve) => { mark = resolve; });
  const held = withLandLock(path, () => new Promise<string>((resolve) => {
    mark();
    release = () => resolve("held");
  }));
  await ready;
  const lock = join(commonDir(path), "land.lock");
  const saved = readFileSync(lock, "utf8");
  const startedAt = saved.trim().split(/\s+/)[2]!;
  const began = Date.now();
  let problem = "";
  try { await withLandLock(path, async () => "late"); }
  catch (error) { problem = (error as Error).message; }
  const waited = Date.now() - began;
  expect(waited).toBeGreaterThanOrEqual(landLockWaitMs - 50);
  expect(waited).toBeLessThan(landLockWaitMs + 1000);
  expect(problem).toStartWith("land-locked:");
  expect(problem).toContain(realpathSync(lock));
  expect(problem).toContain(`PID ${process.pid}`);
  expect(problem).toContain(`czas ${startedAt}`);
  expect(problem).toContain("usuń tylko, gdy ten proces już nie żyje");
  expect(readFileSync(lock, "utf8")).toBe(saved);
  release();
  expect(await held).toBe("held");
}, 20000);

