import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureCandidate, catchupTarget, commitSubject, createCheckout, createTaskWorkspace, createWorkspace, inspectGit, mergeTaskCommits, removeCheckout } from "./workspace.ts";
import type { GitWorkspace } from "./workspace.ts";

const roots: string[] = [];
const created: string[] = [];
const originalPath = process.env.PATH;
const originalHome = process.env.CAISSA_HOME;

afterEach(() => {
  for (const path of created.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  process.env.PATH = originalPath;
  if (originalHome !== undefined) process.env.CAISSA_HOME = originalHome;
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function commit(cwd: string, message: string) {
  git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-m", message]);
}
function subjectOf(cwd: string, sha = "HEAD"): string {
  return git(cwd, ["log", "-1", "--format=%s", sha]);
}
function bodyOf(cwd: string, sha = "HEAD"): string {
  return git(cwd, ["log", "-1", "--format=%b", sha]).trim();
}
function parentsOf(cwd: string, sha = "HEAD"): string[] {
  return git(cwd, ["rev-list", "--parents", "-n", "1", sha]).split(/\s+/).slice(1);
}
function isolate(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-test-home-")));
  roots.push(root);
  const home = join(root, ".caissa");
  mkdirSync(home);
  process.env.CAISSA_HOME = home;
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  process.env.PATH = bin;
  writeFileSync(join(root, "outside.txt"), "outside home\n");
  return home;
}
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-exit-"));
  roots.push(root);
  const path = join(root, "project");
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(join(path, "notes.md"), "base\n");
  writeFileSync(join(path, ".gitignore"), ".env*\n");
  git(path, ["init", "-b", "main"]);
  git(path, ["add", "."]);
  commit(path, "base");
  return path;
}
function integration(path: string, id = "exit-job"): GitWorkspace {
  const createdWorkspace = createWorkspace(path, id, inspectGit(path, id));
  created.push(createdWorkspace.path);
  return createdWorkspace;
}
function task(path: string, gitWorkspace: GitWorkspace, id: string): GitWorkspace {
  const createdWorkspace = createTaskWorkspace(path, gitWorkspace, id);
  created.push(createdWorkspace.path);
  return createdWorkspace;
}
function track(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, ["add", "--", file]);
  commit(cwd, message);
  return git(cwd, ["rev-parse", "HEAD"]);
}

const longGoal = `${"ą".repeat(40)} health endpoint for the approved job\nsecond line must stay out of the subject`;
// "<job>/<task>: <text>" cut at a word with "…" (F-02 app-shell-and-design-tokens: titles cut mid-word, 4 identical merges).
const longSubject = `exit-job/integration: ${"ą".repeat(40)} health…`;

test("commit subjects carry the task prefix and end on a word", () => {
  expect(commitSubject("app-shell-and-design-tokens/foundation", "Wykonać fazy 1–5 z context/changes/app-shell-and-design-tokens/plan.md")).toBe("app-shell-and-design-tokens/foundation: Wykonać fazy 1–5 z…");
  expect(commitSubject("job/shell", "Krótki opis\ndruga linia")).toBe("job/shell: Krótki opis");
  expect(commitSubject("job/x", "a".repeat(100))).toBe(`job/x: ${"a".repeat(64)}…`);
});

test("capture labels only a new commit and does not rewrite a worker commit", () => {
  isolate();
  const path = project();
  const gitWorkspace = integration(path);
  expect(Array.from(longSubject)).toHaveLength(70);
  expect(longSubject).not.toBe(longGoal.split("\n")[0]);
  const clean = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  expect(captureCandidate(gitWorkspace, ["src/app.ts"], longGoal).sha).toBe(clean);
  const worker = track(gitWorkspace.path, "src/app.ts", "export const app = 3;\n", "worker result stays");
  expect(captureCandidate(gitWorkspace, ["src/app.ts"], longGoal).sha).toBe(worker);
  expect(subjectOf(gitWorkspace.path, worker)).toBe("worker result stays");
  expect(bodyOf(gitWorkspace.path, worker)).toBe("");
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 4;\n");
  const captured = captureCandidate(gitWorkspace, ["src/app.ts"], longGoal);
  expect(captured.sha).not.toBe(worker);
  expect(git(gitWorkspace.path, ["rev-parse", `${captured.sha}^`])).toBe(worker);
  expect(subjectOf(gitWorkspace.path, captured.sha)).toBe(longSubject);
  expect(bodyOf(gitWorkspace.path, captured.sha)).toBe(gitWorkspace.id);
  expect(subjectOf(gitWorkspace.path, worker)).toBe("worker result stays");
  expect(git(path, ["rev-parse", "HEAD"])).toBe(gitWorkspace.baseSha);
});

test("task and integration merges keep fast-forward and label only a non-ff commit", async () => {
  isolate();
  const path = project();
  const gitWorkspace = integration(path);
  const left = task(path, gitWorkspace, "left");
  const right = task(path, gitWorkspace, "right");
  const leftSha = track(left.path, "src/app.ts", "export const app = 2;\n", "left worker result");
  const rightSha = track(right.path, "notes.md", "right\n", "right worker result");
  const child = task(path, gitWorkspace, "child");
  expect(mergeTaskCommits(child, []).sha).toBe(child.startSha);
  const forwarded = mergeTaskCommits(child, [{ id: "left", commit: leftSha }]);
  expect(forwarded.sha).toBe(leftSha);
  expect(subjectOf(child.path)).toBe("left worker result");
  expect(parentsOf(child.path)).toEqual([child.startSha]);
  const taskMerge = mergeTaskCommits(child, [{ id: "left", commit: leftSha }, { id: "right", commit: rightSha }], { recover: true });
  expect(taskMerge.sha).not.toBe(leftSha);
  expect(taskMerge.sha).not.toBe(rightSha);
  expect(parentsOf(child.path, taskMerge.sha)).toEqual([leftSha, rightSha]);
  expect(bodyOf(child.path, taskMerge.sha)).toBe(gitWorkspace.id);
  expect(subjectOf(child.path, taskMerge.sha)).toBe("exit-job/child: scal right");
  expect(subjectOf(left.path, leftSha)).toBe("left worker result");
  const integrated = mergeTaskCommits(gitWorkspace, [{ id: "left", commit: leftSha }, { id: "right", commit: rightSha }]);
  expect(parentsOf(gitWorkspace.path, integrated.sha)).toEqual([leftSha, rightSha]);
  expect(subjectOf(gitWorkspace.path, integrated.sha)).toBe("exit-job/integration: scal right");
  expect(bodyOf(gitWorkspace.path, integrated.sha)).toBe(gitWorkspace.id);
  expect(git(gitWorkspace.path, ["rev-parse", "HEAD^1"])).toBe(leftSha);
  const caughtFast = await catchupTarget(path, gitWorkspace);
  expect(caughtFast.sha).toBe(integrated.sha);
  expect(subjectOf(gitWorkspace.path, caughtFast.sha)).toBe("exit-job/integration: scal right");
  const ffWorkspace = integration(path, "ff-job");
  const target = track(path, "other.md", "target\n", "target moved forward");
  const forwardedTarget = await catchupTarget(path, ffWorkspace);
  expect(forwardedTarget.sha).toBe(target);
  expect(subjectOf(ffWorkspace.path)).toBe("target moved forward");
  expect(parentsOf(ffWorkspace.path)).toHaveLength(1);
  gitWorkspace.startSha = integrated.sha;
  writeFileSync(join(gitWorkspace.path, "src/app.ts"), "export const app = 5;\n");
  const ahead = captureCandidate(gitWorkspace, ["src/app.ts"], longGoal);
  const caught = await catchupTarget(path, gitWorkspace);
  expect(caught.sha).not.toBe(ahead.sha);
  expect(caught.sha).not.toBe(target);
  expect(parentsOf(gitWorkspace.path, caught.sha)).toEqual([ahead.sha, target]);
  expect(subjectOf(gitWorkspace.path, caught.sha)).toBe("exit-job/integration: dociągnij main");
  expect(bodyOf(gitWorkspace.path, caught.sha)).toBe(gitWorkspace.id);
  expect(git(path, ["rev-parse", "HEAD"])).toBe(target);
  expect(subjectOf(path, target)).toBe("target moved forward");
});

test("removeCheckout rmdirs empty checkouts, id and hash parents and leaves foreign files", () => {
  const home = isolate();
  const path = project();
  const wt = join(home, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, "foreign-wt.txt"), "keep wt\n");
  const gitWorkspace = integration(path);
  expect(gitWorkspace.path).toMatch(/\/\.caissa\/wt\/[a-f0-9]{12}\/exit-job\/integration$/);
  const idDir = dirname(gitWorkspace.path);
  const hashDir = dirname(idDir);
  writeFileSync(join(idDir, "foreign-id.txt"), "keep id\n");
  removeCheckout(gitWorkspace.path);
  created.pop();
  expect(existsSync(gitWorkspace.path)).toBe(false);
  expect(readFileSync(join(idDir, "foreign-id.txt"), "utf8")).toBe("keep id\n");
  expect(existsSync(hashDir)).toBe(true);
  expect(readFileSync(join(wt, "foreign-wt.txt"), "utf8")).toBe("keep wt\n");
  rmSync(join(idDir, "foreign-id.txt"));
  git(path, ["branch", "-d", gitWorkspace.branch]);
  const again = integration(path);
  const againId = dirname(again.path);
  const againHash = dirname(againId);
  removeCheckout(again.path);
  created.pop();
  expect(existsSync(again.path)).toBe(false);
  expect(existsSync(againId)).toBe(false);
  expect(existsSync(againHash)).toBe(false);
  expect(existsSync(wt)).toBe(true);
  expect(readFileSync(join(wt, "foreign-wt.txt"), "utf8")).toBe("keep wt\n");
  expect(readFileSync(join(dirname(home), "outside.txt"), "utf8")).toBe("outside home\n");
  const sha = git(path, ["rev-parse", "HEAD"]);
  const first = createCheckout(path, sha, "exit-job");
  const second = createCheckout(path, sha, "exit-job");
  created.push(first, second);
  const checkouts = dirname(first);
  writeFileSync(join(checkouts, "foreign-checkouts.txt"), "keep checkouts\n");
  removeCheckout(first);
  created.splice(created.indexOf(first), 1);
  expect(existsSync(first)).toBe(false);
  expect(existsSync(second)).toBe(true);
  expect(readFileSync(join(checkouts, "foreign-checkouts.txt"), "utf8")).toBe("keep checkouts\n");
  removeCheckout(second);
  created.splice(created.indexOf(second), 1);
  expect(existsSync(second)).toBe(false);
  expect(existsSync(checkouts)).toBe(true);
  expect(readFileSync(join(checkouts, "foreign-checkouts.txt"), "utf8")).toBe("keep checkouts\n");
  rmSync(join(checkouts, "foreign-checkouts.txt"));
  const last = createCheckout(path, sha, "exit-job");
  const lastCheckouts = dirname(last);
  const lastId = dirname(lastCheckouts);
  const lastHash = dirname(lastId);
  created.push(last);
  removeCheckout(last);
  created.pop();
  expect(existsSync(last)).toBe(false);
  expect(existsSync(lastCheckouts)).toBe(false);
  expect(existsSync(lastId)).toBe(false);
  expect(existsSync(lastHash)).toBe(false);
  expect(existsSync(wt)).toBe(true);
  expect(existsSync(home)).toBe(true);
  expect(readFileSync(join(wt, "foreign-wt.txt"), "utf8")).toBe("keep wt\n");
});
