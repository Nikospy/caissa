import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { discussionMain, discussionStatus } from "./discussion.ts";
import { readFailure } from "./failure.ts";

const temporary: string[] = [];
const saved = { PATH: process.env.PATH, HERDR_ENV: process.env.HERDR_ENV, HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH, HERDR_PANE_ID: process.env.HERDR_PANE_ID, exitCode: process.exitCode };
afterEach(() => {
  process.env.PATH = saved.PATH;
  process.exitCode = saved.exitCode ?? 0;
  for (const key of ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID"] as const) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const counsel = {
  king: { client: "omp", model: "openai-codex/gpt-6-luna" },
  sage: { client: "claude", model: "haiku" },
  queen: { client: "omp", model: "openai-codex/gpt-6-luna" },
};

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-recover-")));
  temporary.push(root);
  for (const args of [["init", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]]) {
    const result = Bun.spawnSync(["/usr/bin/git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  return root;
}

function executable(dir: string, name: string, source: string) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}\n`);
  chmodSync(path, 0o755);
}

function useEnv(bin: string, runningPid?: number) {
  executable(bin, "ps", runningPid === undefined
    ? `const result = Bun.spawnSync(["/bin/ps", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" }); process.stdout.write(result.stdout); process.exit(result.exitCode ?? 1);`
    : `const pid = process.argv[process.argv.indexOf("-p") + 1]; if (pid === ${JSON.stringify(String(runningPid))}) { process.stdout.write(process.env.FAKE_COMMAND ?? ""); process.exit(0); } process.exit(1);`);
  executable(bin, "git", `const result = Bun.spawnSync(["/usr/bin/git", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" }); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode ?? 1);`);
  executable(bin, "herdr", `const [group, action] = process.argv.slice(2);
const owned = { pane_id: "p1", terminal_id: "t1", tab_id: "king-tab", workspace_id: "ws1" };
if (group === "pane" && action === "list") { console.log(JSON.stringify({ result: { panes: [] } })); process.exit(0); }
if (group === "pane" && action === "get") {
  if (process.env.PANE_GONE === "1") { console.error("pane not found"); process.exit(1); }
  console.log(JSON.stringify({ result: { pane: owned } })); process.exit(0);
}
if (group === "pane" && action === "process-info") { console.log(JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_process_group_id: 100 } } })); process.exit(0); }
if (group === "pane" && action === "close") process.exit(0);
if (group === "pane" && action === "current") { console.log(JSON.stringify({ result: { pane: { pane_id: "caller", terminal_id: "caller-terminal", tab_id: "king-tab", workspace_id: "ws1" } } })); process.exit(0); }
if (group === "pane" && action === "split") { console.error("split refused"); process.exit(1); }
if (group === "tab" && action === "close") process.exit(0);
console.error("unexpected herdr " + process.argv.slice(2).join(" ")); process.exit(1);`);
  executable(bin, "omp", `if (process.argv[2] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); } process.exit(0);`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); } process.exit(0);`);
  for (const dir of ["discovery", "config", "mcp"]) mkdirSync(join(bin, "../src", dir), { recursive: true });
  writeFileSync(join(bin, "../src/discovery/index.ts"), "export const initializeWithSettings = () => () => {};");
  writeFileSync(join(bin, "../src/config/settings.ts"), "export const Settings = {loadReadOnly: async () => ({})};");
  writeFileSync(join(bin, "../src/mcp/config.ts"), "export const loadAllMCPConfigs = async () => ({configs: {}});");
  process.env.PATH = bin;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = "test-socket";
  process.env.HERDR_PANE_ID = "caller";
}

function seed(root: string, id: string, extra: Record<string, unknown> = {}) {
  const directory = join(root, ".git/caissa", id);
  const packet = join(directory, "deliberation/1/packet");
  mkdirSync(packet, { recursive: true });
  mkdirSync(join(directory, "deliberation/1/evidence"));
  const request = { id, project: root, intent: "Keep a private outline", answers: [], models: counsel, trial: false, snapshot: {} };
  const requestBytes = JSON.stringify(request, null, 2) + "\n";
  writeFileSync(join(packet, "request.json"), requestBytes);
  const state = {
    version: 1, id, project: root, revision: 1, phase: "recon", requestDigest: createHash("sha256").update(requestBytes).digest("hex"),
    token: "owner-token", host: hostname(), socket: "test-socket", pane: "p1", terminal: "t1", herdrWorkspace: "ws1",
    controller: 2147483646, modelStarted: true, updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
  };
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify(state, null, 2) + "\n");
  writeFileSync(join(directory, "failure.json"), JSON.stringify({ stage: "recon", message: "controller vanished", at: "2026-01-01T00:00:00.000Z", token: "owner-token", attempt: 1 }));
  return directory;
}

async function printed(action: () => Promise<void>) {
  const logs: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await action(); }
  finally { console.log = log; }
  return JSON.parse(logs.join("\n")) as { phase?: string; next?: string; failure?: { message?: string }; controller?: string; closed?: boolean; instruction?: string };
}

test("status shows a consultation failure and resume, without treating unknown as stopped", async () => {
  const root = project();
  useEnv(join(root, "bin"));
  const directory = seed(root, "dead-id");
  const status = await printed(() => discussionStatus(directory, root, "status"));
  expect(status.failure?.message).toBe("controller vanished");
  expect(status.controller).toBe("stopped");
  expect(status.next).toContain("resume");
  expect(status.next).toContain("dead-id");
  expect(status.phase).toBe("recon");
  const unknown = seed(root, "unknown-id", { controller: undefined, socket: "other-socket" });
  await expect(discussionStatus(unknown, root, "resume")).rejects.toThrow(/Nie można potwierdzić|status/);
  expect(JSON.parse(readFileSync(join(unknown, "deliberation.json"), "utf8")).phase).toBe("recon");
});

test("resume marks a stopped consultation blocked and clarify --refresh does not relaunch by itself", async () => {
  const root = project();
  useEnv(join(root, "bin"));
  const directory = seed(root, "resume-id");
  const status = await printed(() => discussionStatus(directory, root, "resume"));
  expect(status.phase).toBe("blocked");
  expect(status.closed).toBe(true);
  expect(status.next).toContain("clarify");
  expect(status.next).toContain("--refresh");
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).phase).toBe("blocked");
  await expect(discussionMain(["clarify", root, "--id", "resume-id", "--refresh"])).rejects.toThrow(/split refused/);
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).phase).toBe("blocked");
});

test("a live controller and an unknown model are not resumed into blocked", async () => {
  const root = project();
  const live = 424242;
  useEnv(join(root, "bin"), live);
  const directory = seed(root, "live-id", { controller: live });
  process.env.FAKE_COMMAND = `${directory} owner-token`;
  await expect(discussionStatus(directory, root, "resume")).rejects.toThrow(/nadal pracuje|status/);
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).phase).toBe("recon");
  const ambiguous = seed(root, "model-id");
  writeFileSync(join(ambiguous, "deliberation/1/evidence/recon.prompt.md"), "prompt");
  await expect(discussionStatus(ambiguous, root, "resume")).rejects.toThrow(/Unknown process ownership/);
  expect(JSON.parse(readFileSync(join(ambiguous, "deliberation.json"), "utf8")).phase).toBe("recon");
  expect(readFailure(ambiguous)?.message).toBe("controller vanished");
});

test("a manually closed pane still lets resume finish without editing JSON by hand", async () => {
  const root = project();
  useEnv(join(root, "bin"));
  process.env.PANE_GONE = "1";
  const directory = seed(root, "gone-id", { herdrWorkspace: undefined });
  const status = await printed(() => discussionStatus(directory, root, "resume"));
  expect(status.phase).toBe("blocked");
  expect(status.closed).toBe(true);
});
