import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { launcher } from "./shared.ts";
import { jobStateRoot } from "./workspace.ts";
import { freshProposal, proposalFor } from "./test-proposal.ts";
import { processAlive } from "./recovery.ts";

const roots: string[] = [];
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

// Polls and holds wait on other OS processes. Fake timers cannot advance them.
function executable(dir: string, name: string, source: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}\n`);
  chmodSync(path, 0o755);
}

function gitRepo(name: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `caissa-${name}-`)));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  executable(bin, "git", `const result = Bun.spawnSync(["/usr/bin/git", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" }); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode ?? 1);`);
  const project = join(root, "project");
  mkdirSync(project);
  for (const args of [["init", "-b", "main"], ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]]) {
    const committed = Bun.spawnSync(["/usr/bin/git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
    if (committed.exitCode) throw new Error(committed.stderr.toString());
  }
  return { root, bin, project };
}

function herdr(bin: string) {
  executable(bin, "herdr", `const args = process.argv.slice(2);
const pane = { pane_id: "owned-pane", terminal_id: "owned-terminal", tab_id: "king-tab", workspace_id: "workspace" };
const ok = (result) => { console.log(JSON.stringify({ result })); process.exit(0); };
if (args[0] === "agent") process.exit(0);
if (args[0] === "pane" && args[1] === "current") ok({ pane: { pane_id: "caller", terminal_id: "caller-terminal", tab_id: "king-tab", workspace_id: "workspace" } });
if (args[0] === "pane" && args[1] === "list") ok({ panes: [pane] });
if (args[0] === "pane" && args[1] === "split") ok({ pane });
if (args[0] === "pane" && args[1] === "rename") ok({});
if (args[0] === "pane" && args[1] === "run") process.exit(0);
if (args[0] === "pane" && args[1] === "get") ok({ pane });
if (args[0] === "pane" && args[1] === "process-info") ok({ process_info: { shell_pid: 100, foreground_process_group_id: 100 } });
if (args[0] === "pane" && args[1] === "close") ok({});
console.error("unexpected herdr " + args.join(" "));
process.exit(1);`);
}

function clients(bin: string) {
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }, { selector: "zai/glm-5.3-flash" }, { selector: "anthropic/claude-haiku-5-5" }] }));
  process.exit(0);
}
await Bun.sleep(30000);`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
process.exit(0);`);
}

function deliverFixture(checks: { name: string; argv: string[]; timeoutMs?: number }[] = []) {
  const repo = gitRepo("deliver");
  herdr(repo.bin);
  clients(repo.bin);
  writeFileSync(join(repo.project, "source.md"), "original facts");
  Bun.spawnSync(["/usr/bin/git", "-C", repo.project, "add", "source.md"]);
  const committed = Bun.spawnSync(["/usr/bin/git", "-C", repo.project, "-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "source"], { stdout: "pipe", stderr: "pipe" });
  if (committed.exitCode) throw new Error(committed.stderr.toString());
  const brief = { goal: "Summarize", context: "Keep facts", constraints: [], inputs: ["source.md"], outputs: ["summary.md"], acceptance: [{ id: "facts", requirement: "Keep facts", files: ["summary.md"] }], checks, timeouts: { agentMs: 3000 } };
  writeFileSync(join(repo.root, "brief.json"), JSON.stringify(brief));
  writeFileSync(join(repo.root, "models.json"), JSON.stringify({ queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } }));
  const env = { ...process.env, PATH: repo.bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: join(repo.root, "socket"), HERDR_PANE_ID: "king-pane" };
  const launch = ["deliver", repo.project, "--id", "job", "--proposal", proposalFor(repo.project, jobStateRoot(repo.project) + "/job", brief), "--models", join(repo.root, "models.json"), "--go", "approved stub scenario"];
  return { ...repo, env, launch, state: join(jobStateRoot(repo.project), "job") };
}

async function until(check: () => boolean, label: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(label);
    await Bun.sleep(5);
  }
}

test("SIGTERM do status --id nie zmienia run.json ani failure.json żywego joba", async () => {
  const repo = gitRepo("status-signal");
  const held = join(repo.root, "ps-held");
  executable(repo.bin, "ps", `require("node:fs").writeFileSync(${JSON.stringify(held)}, String(process.pid));
await Bun.sleep(20000);
const result = Bun.spawnSync(["/bin/ps", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" });
process.stdout.write(result.stdout);
process.exit(result.exitCode ?? 1);`);
  const directory = join(jobStateRoot(repo.project), "job");
  const evidence = join(directory, "evidence");
  mkdirSync(evidence, { recursive: true });
  const sleep = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
  const runPath = join(directory, "run.json");
  const failurePath = join(directory, "failure.json");
  writeFileSync(join(evidence, "model.stdout.process.json"), JSON.stringify({ host: hostname(), owner: 1, pid: sleep.pid, stopped: false }));
  writeFileSync(runPath, JSON.stringify({
    version: 1, id: "job", project: repo.project, packetDigest: "packet", approval: "go", token: "token",
    host: hostname(), socket: "socket", controller: process.pid, phase: "worker", attempt: 0, updatedAt: "2026-01-01T00:00:00.000Z",
    models: { queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } },
  }));
  writeFileSync(failurePath, "{\"stage\":\"worker\",\"message\":\"zostaw\"}\n");
  const before = readFileSync(runPath);
  const failureBefore = readFileSync(failurePath);
  const env = { ...process.env, PATH: repo.bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: "socket" };
  const child = Bun.spawn([process.execPath, launcher, "status", repo.project, "--id", "job"], { env, stdout: "pipe", stderr: "pipe" });
  try {
    await until(() => existsSync(held), "status nie doszedł do ps");
    child.kill("SIGTERM");
    const psPid = Number(readFileSync(held, "utf8"));
    // spawnSync blocks the loop; if the handler is deferred, unblock ps so it runs and must still not stop the job.
    await until(() => !processAlive(child.pid!) || !processAlive(psPid), "ani status, ani ps nie ustąpił", 500).catch(() => undefined);
    if (processAlive(child.pid!)) process.kill(psPid, "SIGTERM");
    expect(await child.exited).not.toBe(0);
    expect(readFileSync(runPath)).toEqual(before);
    expect(readFileSync(failurePath)).toEqual(failureBefore);
    expect(processAlive(sleep.pid!)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    try { process.kill(-sleep.pid!, "SIGKILL"); } catch { /* already gone */ }
  }
}, 20000);

test("SIGTERM kontrolera daje blocked/failure Kontroler zatrzymany przez SIGTERM", async () => {
  const f = deliverFixture();
  const started = Bun.spawn([process.execPath, launcher, ...freshProposal(f.launch)], { env: f.env, stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(started.stderr).text();
  expect(await started.exited, stderr).toBe(0);
  const initial = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")) as { token: string };
  const controller = Bun.spawn([process.execPath, launcher, "_run", f.state, initial.token], { env: f.env, stdout: "pipe", stderr: "pipe" });
  try {
    await until(() => existsSync(join(f.state, "controller.claim")), "kontroler nie zapisał claim");
    controller.kill("SIGTERM");
    await controller.exited;
    const run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
    expect(run).toMatchObject({ phase: "blocked", reason: "failure", problem: "Kontroler zatrzymany przez SIGTERM." });
    expect(JSON.parse(readFileSync(join(f.state, "failure.json"), "utf8")).signal).toBe("SIGTERM");
  } finally { controller.kill("SIGKILL"); }
}, 20000);

test("status podczas preflightu deliver --proposal nie mówi, że joba nie ma", async () => {
  const marker = join(tmpdir(), `caissa-preflight-${process.pid}-${Date.now()}`);
  roots.push(marker);
  const f = deliverFixture([{
    name: "baseline",
    timeoutMs: 30000,
    argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid)); await Bun.sleep(20000)`],
  }]);
  // Q18: deliver's own TMPDIR holds its caissa-baseline-*; the baseline check runs in a detached group SIGTERM to deliver does not reach.
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "caissa-deliver-tmp-")));
  roots.push(temporary);
  const child = Bun.spawn([process.execPath, launcher, ...freshProposal(f.launch)], { env: { ...f.env, TMPDIR: temporary }, stdout: "pipe", stderr: "pipe" });
  let check = 0;
  try {
    await until(() => existsSync(marker) && readFileSync(marker, "utf8") !== "", "preflight nie wystartował", 15000);
    check = Number(readFileSync(marker, "utf8"));
    const status = Bun.spawnSync([process.execPath, launcher, "status", f.project, "--id", "job"], { env: f.env, stdout: "pipe", stderr: "pipe" });
    const text = status.stdout.toString() + status.stderr.toString();
    expect(text).not.toContain("Nie ma takiego joba");
    // The finished consultation owns the directory until run.json appears.
    expect(JSON.parse(status.stdout.toString())).toMatchObject({ id: "job", phase: "awaiting-go" });
    expect(status.exitCode).toBe(0);
    child.kill("SIGTERM");
    await child.exited;
    await until(() => !processAlive(check), "check bazowy przeżył SIGTERM do deliver", 5000);
    expect(readdirSync(temporary)).toEqual([]);
  } finally {
    child.kill("SIGTERM"); await child.exited;
    if (check && processAlive(check)) try { process.kill(-check, "SIGKILL"); } catch { /* already gone */ }
  }
}, 20000);

test("status w oknie inspect consider nie mówi, że joba nie ma", async () => {
  const repo = gitRepo("consider");
  clients(repo.bin);
  const marker = join(repo.root, "inspect-held");
  executable(repo.bin, "herdr", `const args = process.argv.slice(2);
if (args[0] === "agent" && args[1] === "list") {
  require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");
  await Bun.sleep(20000);
  console.log(JSON.stringify({ result: { agents: [] } }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "current") {
  console.log(JSON.stringify({ result: { pane: { pane_id: "caller", tab_id: "king-tab", workspace_id: "workspace" } } }));
  process.exit(0);
}
console.error("unexpected herdr " + args.join(" "));
process.exit(1);`);
  const models = join(repo.root, "models.json");
  writeFileSync(models, JSON.stringify({
    king: { client: "omp", model: "openai-codex/gpt-6-luna" },
    sage: { client: "claude", model: "haiku" },
    queen: { client: "omp", model: "openai-codex/gpt-6-luna" },
  }));
  const env = { ...process.env, PATH: repo.bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: "test-socket", HERDR_PANE_ID: "caller" };
  const directory = join(jobStateRoot(repo.project), "outline");
  const child = Bun.spawn([process.execPath, launcher, "consider", repo.project, "--id", "outline", "--intent", "Keep a private outline", "--models", models], { env, stdout: "pipe", stderr: "pipe" });
  try {
    await until(() => existsSync(marker), "inspect nie zawołał herdr");
    expect(existsSync(join(directory, "transition.claim"))).toBe(true);
    expect(existsSync(join(directory, "deliberation.json"))).toBe(false);
    const status = Bun.spawnSync([process.execPath, launcher, "status", repo.project, "--id", "outline"], { env, stdout: "pipe", stderr: "pipe" });
    const text = status.stdout.toString() + status.stderr.toString();
    expect(text, status.stderr.toString()).not.toContain("Nie ma takiego joba");
    expect(JSON.parse(status.stdout.toString())).toMatchObject({ id: "outline", phase: "preflight" });
    expect(text).toContain("przygotowanie");
  } finally { child.kill("SIGTERM"); await child.exited; }
}, 20000);

test("SIGTERM po execution.claim i przed run.json nie zostawia claimu, a ponowny deliver przechodzi", async () => {
  const f = deliverFixture();
  const claim = join(f.state, "execution.claim");
  const runPath = join(f.state, "run.json");
  // inspectGit is the first git call after the claim. Holding it keeps the window open; a real signal cannot be faked.
  const held = join(f.root, "git-held");
  executable(f.bin, "git", `const fs = require("node:fs");
if (fs.existsSync(${JSON.stringify(claim)}) && !fs.existsSync(${JSON.stringify(runPath)}) && !fs.existsSync(${JSON.stringify(held)})) {
  fs.writeFileSync(${JSON.stringify(held)}, "1");
  await Bun.sleep(1500);
}
const result = Bun.spawnSync(["/usr/bin/git", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" });
process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode ?? 1);`);
  let caught = false;
  for (let attempt = 0; attempt < 4 && !caught; attempt++) {
    rmSync(f.state, { recursive: true, force: true });
    rmSync(held, { force: true });
    const child = Bun.spawn([process.execPath, launcher, ...freshProposal(f.launch)], { env: f.env, stdout: "pipe", stderr: "pipe" });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(claim) && !existsSync(runPath)) {
        child.kill("SIGTERM");
        caught = true;
        break;
      }
      await Bun.sleep(5);
    }
    if (!caught) child.kill("SIGTERM");
    await child.exited;
    if (existsSync(runPath)) caught = false;
  }
  expect(caught, "nie złapano okna claim przed run.json").toBe(true);
  expect(existsSync(claim)).toBe(false);
  expect(existsSync(runPath)).toBe(false);
  const again = Bun.spawn([process.execPath, launcher, ...freshProposal(f.launch)], { env: f.env, stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(again.stderr).text();
  const stdout = await new Response(again.stdout).text();
  expect(await again.exited, stderr).toBe(0);
  expect(stdout).toContain("queued");
  expect(stderr).not.toContain("already exists");
  expect(stderr).not.toContain("already claimed");
}, 30000);

test("osierocony execution.claim usuwa katalog, a deliver z tym ID przechodzi preflight", async () => {
  const f = deliverFixture();
  mkdirSync(f.state, { recursive: true });
  writeFileSync(join(f.state, "execution.claim"), "");
  writeFileSync(join(f.state, "zostaje"), "x");
  const status = Bun.spawnSync([process.execPath, launcher, "status", f.project, "--id", "job"], { env: f.env, stdout: "pipe", stderr: "pipe" });
  const text = status.stdout.toString() + status.stderr.toString();
  expect(text).not.toContain("Nie ma takiego joba");
  const view = JSON.parse(status.stdout.toString()) as { phase: string; next: string };
  expect(view.phase).toBe("preflight");
  expect(view.next).toBe(`rm -rf ${JSON.stringify(f.state)}`);
  const cleaned = Bun.spawnSync(["/bin/sh", "-c", view.next], { stdout: "pipe", stderr: "pipe" });
  expect(cleaned.exitCode, cleaned.stderr.toString()).toBe(0);
  expect(existsSync(f.state)).toBe(false);
  const again = Bun.spawn([process.execPath, launcher, ...freshProposal(f.launch)], { env: f.env, stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(again.stderr).text();
  const stdout = await new Response(again.stdout).text();
  expect(await again.exited, stderr).toBe(0);
  expect(stderr).not.toContain("already exists");
  expect(stdout).toContain("queued");
}, 30000);

test("martwy transition.claim starszy niż 60 s daje to samo rm -rf, a żywy właściciel zostaje", () => {
  const repo = gitRepo("stale-claim");
  const directory = join(jobStateRoot(repo.project), "outline");
  mkdirSync(directory, { recursive: true });
  const claim = join(directory, "transition.claim");
  const past = new Date(Date.now() - 120_000);
  writeFileSync(claim, JSON.stringify({ pid: 2 ** 22 + 9, host: hostname(), at: past.getTime() }));
  utimesSync(claim, past, past);
  const env = { ...process.env, PATH: repo.bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: "socket" };
  const status = Bun.spawnSync([process.execPath, launcher, "status", repo.project, "--id", "outline"], { env, stdout: "pipe", stderr: "pipe" });
  const view = JSON.parse(status.stdout.toString()) as { phase: string; instruction: string; next: string };
  expect(status.stderr.toString()).not.toContain("Nie ma takiego joba");
  expect(view.phase).toBe("preflight");
  expect(view.next).toBe(`rm -rf ${JSON.stringify(directory)}`);
  const cleaned = Bun.spawnSync(["/bin/sh", "-c", view.next], { stdout: "pipe", stderr: "pipe" });
  expect(cleaned.exitCode, cleaned.stderr.toString()).toBe(0);
  expect(existsSync(directory)).toBe(false);
  mkdirSync(directory, { recursive: true });
  writeFileSync(claim, JSON.stringify({ pid: process.pid, host: hostname(), at: past.getTime() }));
  utimesSync(claim, past, past);
  const held = Bun.spawnSync([process.execPath, launcher, "status", repo.project, "--id", "outline"], { env, stdout: "pipe", stderr: "pipe" });
  const live = JSON.parse(held.stdout.toString()) as { instruction: string; next: string };
  expect(live.instruction).toContain("przygotowanie");
  expect(live.next).toContain("status");
  expect(live.next).not.toContain("rm ");
});
