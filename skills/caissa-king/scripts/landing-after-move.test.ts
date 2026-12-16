import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { launcher } from "./shared.ts";
import { manifest } from "./outcome.ts";
import type { Run } from "./outcome.ts";
import { createWorkspace, inspectGit, jobStateRoot, removeCheckout } from "./workspace.ts";
import type { GitWorkspace } from "./workspace.ts";

const roots: string[] = [];
const created: string[] = [];
afterEach(() => {
  for (const path of created.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}

function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-land-move-")));
  roots.push(root);
  const path = join(root, "project");
  mkdirSync(path);
  writeFileSync(join(path, "note.txt"), "base\n");
  git(path, ["init", "-b", "main"]);
  git(path, ["add", "note.txt"]);
  git(path, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base"]);
  return path;
}

type Landed = { gitWorkspace: GitWorkspace; sha: string; tree: string; expectedHead: string };

function candidate(path: string): Landed {
  const base = inspectGit(path, "job");
  const gitWorkspace = createWorkspace(path, "job", base);
  created.push(gitWorkspace.path);
  writeFileSync(join(gitWorkspace.path, "note.txt"), "landed\n");
  git(gitWorkspace.path, ["add", "note.txt"]);
  git(gitWorkspace.path, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "candidate"]);
  const sha = git(gitWorkspace.path, ["rev-parse", "HEAD"]);
  return { gitWorkspace, sha, tree: git(path, ["rev-parse", `${sha}^{tree}`]), expectedHead: base.baseSha };
}

function moveTarget(path: string) {
  writeFileSync(join(path, "later.txt"), "later\n");
  git(path, ["add", "later.txt"]);
  git(path, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "target moved"]);
}

function seed(path: string, landed: Landed, fields: Record<string, unknown> = {}) {
  const directory = join(jobStateRoot(path), "job");
  mkdirSync(join(directory, "approved/inputs"), { recursive: true });
  mkdirSync(join(directory, "allocation"), { recursive: true });
  mkdirSync(join(directory, "evidence"), { recursive: true });
  const brief = {
    goal: "Land the note", context: "Fixture", constraints: [], inputs: ["note.txt"], outputs: ["note.txt"],
    acceptance: [{ id: "note", requirement: "Note lands", files: ["note.txt"] }], checks: [],
    delivery: { mode: "integrate" },
  };
  const models = {
    queen: { client: "omp", model: "openai-codex/gpt-6-luna" },
    worker: { client: "omp", model: "openai-codex/gpt-6-luna" },
    arbiter: { client: "claude", model: "haiku" },
  };
  writeFileSync(join(directory, "approved/brief.json"), JSON.stringify(brief));
  writeFileSync(join(directory, "approved/models.json"), JSON.stringify(models));
  writeFileSync(join(directory, "approved/approval.txt"), "go\n");
  writeFileSync(join(directory, "allocation/plan.json"), JSON.stringify({
    rationale: "One note", tasks: [{ id: "author", instructions: "Write the note", dependsOn: [], outputs: ["note.txt"] }],
  }));
  const revision = fields.evaluationRevision ? `-catchup-${fields.evaluationRevision}` : "";
  writeFileSync(join(directory, "evidence", `checks-0${revision}.json`), JSON.stringify([{ name: "noop", argv: ["true"], exit: 0, stdout: "", stderr: "" }]));
  writeFileSync(join(directory, "evidence", `arbiter-0${revision}.json`), JSON.stringify({
    candidate: landed.sha, verdict: "PASS", criteria: [{ id: "note", passed: true, evidence: "note.txt present" }],
  }));
  const socket = join(directory, "../socket");
  writeFileSync(join(directory, "run.json"), JSON.stringify({
    version: 1, id: "job", project: path, approval: "go", approvedAt: new Date().toISOString(), trial: false, models,
    packetDigest: manifest(join(directory, "approved")).digest, inputs: manifest(join(directory, "approved/inputs")),
    host: hostname(), socket, token: "token-job", attempt: 0, phase: "land", resumePhase: "land", mode: "integrate",
    targetBranch: "main", expectedHead: landed.expectedHead, candidateSha: landed.sha, candidateTree: landed.tree,
    gitBase: { baseSha: landed.gitWorkspace.baseSha, baseBranch: landed.gitWorkspace.baseBranch, sourceStatus: landed.gitWorkspace.sourceStatus },
    git: landed.gitWorkspace, work: { planDigest: manifest(join(directory, "allocation")).digest, jobs: [] },
    updatedAt: new Date().toISOString(), ...fields,
  }));
  return { directory, socket };
}

function envFor(path: string, socket: string): NodeJS.ProcessEnv {
  const bin = join(path, "../bin");
  mkdirSync(bin, { recursive: true });
  if (!existsSync(join(bin, "git"))) symlinkSync("/usr/bin/git", join(bin, "git"));
  if (!existsSync(join(bin, "ps"))) symlinkSync("/bin/ps", join(bin, "ps"));
  const herdr = join(bin, "herdr");
  if (!existsSync(herdr)) {
    writeFileSync(herdr, `#!${process.execPath}
const args = process.argv.slice(2);
const pane = { pane_id: "king", terminal_id: "term", tab_id: "tab", workspace_id: "ws" };
const job = { pane_id: "job-pane", terminal_id: "job-term", tab_id: "tab", workspace_id: "ws" };
if (args[0] === "pane" && args[1] === "current") console.log(JSON.stringify({ result: { pane } }));
else if (args[0] === "pane" && args[1] === "list") console.log(JSON.stringify({ result: { panes: [pane] } }));
else if (args[0] === "pane" && args[1] === "split") console.log(JSON.stringify({ result: { pane: job } }));
else if (args[0] === "pane" && args[1] === "rename") console.log(JSON.stringify({ result: {} }));
else if (args[0] === "pane" && args[1] === "run") process.exit(0);
else { console.error("unexpected herdr " + args.join(" ")); process.exit(1); }
`);
    chmodSync(herdr, 0o755);
  }
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, HERDR_ENV: "1", HERDR_SOCKET_PATH: socket, HERDR_PANE_ID: "king", CAISSA_WAKE: "0" };
}

async function cli(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, launcher, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

test("landAndCheck completes when the candidate is already in a target that moved on", async () => {
  const path = project();
  const landed = candidate(path);
  git(path, ["merge", "--ff-only", landed.sha]);
  moveTarget(path);
  expect(git(path, ["merge-base", "--is-ancestor", landed.sha, "HEAD"])).toBe("");
  expect(git(path, ["rev-parse", "HEAD"])).not.toBe(landed.sha);
  const seeded = seed(path, landed);
  const result = await cli(["_run", seeded.directory, "token-job"], envFor(path, seeded.socket));
  expect(result.exit, result.stderr).toBe(0);
  const run = JSON.parse(readFileSync(join(seeded.directory, "run.json"), "utf8")) as Run;
  expect(run.phase).toBe("complete");
  expect(run.landedSha).toBe(landed.sha);
  expect(git(path, ["merge-base", "--is-ancestor", landed.sha, "HEAD"])).toBe("");
});

test("resume after a crash between landing and complete finishes when the target has moved on", async () => {
  const path = project();
  const landed = candidate(path);
  git(path, ["merge", "--ff-only", landed.sha]);
  moveTarget(path);
  const seeded = seed(path, landed, { controller: 2 ** 22 + 7 });
  const env = envFor(path, seeded.socket);
  const resumed = await cli(["resume", path, "--id", "job"], env);
  expect(resumed.exit, resumed.stderr).toBe(0);
  expect(JSON.parse(resumed.stdout).phase).toBe("queued");
  const token = (JSON.parse(readFileSync(join(seeded.directory, "run.json"), "utf8")) as Run).token;
  const finished = await cli(["_run", seeded.directory, token, "--recover"], env);
  expect(finished.exit, finished.stderr).toBe(0);
  const run = JSON.parse(readFileSync(join(seeded.directory, "run.json"), "utf8")) as Run;
  expect(run.phase).toBe("complete");
  expect(run.landedSha).toBe(landed.sha);
  expect(run.reason).toBeUndefined();
});

test("a missing SHA on a moved target stays target-moved and does not complete", async () => {
  const path = project();
  const landed = candidate(path);
  moveTarget(path);
  const ancestor = Bun.spawnSync(["/usr/bin/git", "-C", path, "merge-base", "--is-ancestor", landed.sha, "HEAD"]);
  expect(ancestor.exitCode).not.toBe(0);
  const seeded = seed(path, landed, { evaluationRevision: 1 });
  const result = await cli(["_run", seeded.directory, "token-job"], envFor(path, seeded.socket));
  expect(result.exit, result.stderr).toBe(1);
  const run = JSON.parse(readFileSync(join(seeded.directory, "run.json"), "utf8")) as Run;
  expect(run.phase).not.toBe("complete");
  expect(run.reason).toBe("target-moved");
  expect(run.landedSha).toBeUndefined();
  expect(git(path, ["rev-parse", "HEAD"])).not.toBe(landed.sha);
});
