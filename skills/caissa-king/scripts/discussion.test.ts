import "./test-home.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { consultationContext, discussionMain, discussionStatus, feasibilityHeadings, recordDiscussionFailure } from "./discussion.ts";
import { launcher } from "./shared.ts";
import { readEntries, recordLedger } from "./ledger.ts";
import type { Request } from "./proposal.ts";
import { processAlive } from "./recovery.ts";

const report = ["# report", ...feasibilityHeadings].join("\n");

const temporary: string[] = [];
const saved = {
  PATH: process.env.PATH,
  HERDR_ENV: process.env.HERDR_ENV,
  HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
  HERDR_PANE_ID: process.env.HERDR_PANE_ID,
  exitCode: process.exitCode,
};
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-discussion-")));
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

function useEnv(bin: string) {
  executable(bin, "ps", `const result = Bun.spawnSync(["/bin/ps", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" }); process.stdout.write(result.stdout); process.exit(result.exitCode);`);
  executable(bin, "git", `const result = Bun.spawnSync(["/usr/bin/git", ...process.argv.slice(2)], { stdout: "pipe", stderr: "pipe" }); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode);`);
  process.env.PATH = bin;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = "test-socket";
  process.env.HERDR_PANE_ID = "caller";
}

function installHerdr(bin: string, modeFile: string) {
  executable(bin, "herdr", `const mode = (await Bun.file(${JSON.stringify(modeFile)}).text()).trim();
const [group, action] = process.argv.slice(2);
const caller = { pane_id: "caller", terminal_id: "caller-terminal", tab_id: "king-tab", workspace_id: "ws1" };
const owned = { pane_id: "p1", terminal_id: "t1", tab_id: "king-tab", workspace_id: "ws1" };
if (group === "agent" && action === "list") {
  console.log(JSON.stringify({ result: { agents: [] } }));
  process.exit(0);
}
if (group === "pane" && action === "current") {
  console.log(JSON.stringify({ result: { pane: caller } }));
  process.exit(0);
}
if (group === "pane" && action === "list") {
  console.log(JSON.stringify({ result: { panes: [] } }));
  process.exit(0);
}
if (group === "pane" && action === "layout") {
  console.log(JSON.stringify({ result: { layout: { panes: [{ pane_id: "caller", rect: { x: 0, y: 0, width: 80, height: 40 } }] } } }));
  process.exit(0);
}
if (group === "pane" && action === "split") {
  if (mode === "split-fail") { console.error("split refused"); process.exit(1); }
  if (mode === "split-invalid") { console.log(JSON.stringify({ result: { pane: {} } })); process.exit(0); }
  console.log(JSON.stringify({ result: { pane: owned } }));
  process.exit(0);
}
if (group === "pane" && action === "rename") { console.log(JSON.stringify({result:{}})); process.exit(0); }
if (group === "pane" && action === "get") {
  console.log(JSON.stringify({ result: { pane: owned } }));
  process.exit(0);
}
if (group === "pane" && action === "process-info") {
  console.log(JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_process_group_id: 100 } } }));
  process.exit(0);
}
if (group === "pane" && action === "close") { console.log(JSON.stringify({result:{}})); process.exit(0); }
if (group === "pane" && action === "run") {
  if (mode === "run-fail") { console.error("run refused"); process.exit(1); }
  process.exit(0);
}
if (group === "tab" && action === "list") {
  console.log(JSON.stringify({ result: { tabs: [] } }));
  process.exit(0);
}
if (group === "tab" && action === "create") {
  console.log(JSON.stringify({ result: { tab: { tab_id: "overflow", label: "♛ caissa", pane_count: 1 }, root_pane: { pane_id: "p-overflow", terminal_id: "t-overflow", tab_id: "overflow", workspace_id: "ws1" } } }));
  process.exit(0);
}
if (group === "tab" && action === "close") process.exit(0);
console.error("unexpected herdr " + process.argv.slice(2).join(" "));
process.exit(1);
`);
}

function installClients(bin: string, behavior: "ok" | "preflight-fail") {
  mkdirSync(join(bin, "../src/discovery"), { recursive: true });
  mkdirSync(join(bin, "../src/config"), { recursive: true });
  mkdirSync(join(bin, "../src/mcp"), { recursive: true });
  writeFileSync(join(bin, "../src/discovery/index.ts"), "export const initializeWithSettings = () => () => {};");
  writeFileSync(join(bin, "../src/config/settings.ts"), "export const Settings = {loadReadOnly: async () => ({})};");
  writeFileSync(join(bin, "../src/mcp/config.ts"), "export const loadAllMCPConfigs = async () => ({configs: {chosen: {env: {SECRET: 'never-forward'}}}});");
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") {
  if (${behavior === "preflight-fail"}) { console.error("model preflight unavailable"); process.exit(1); }
  console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] }));
  process.exit(0);
}
process.exit(0);
`);
  executable(bin, "claude", `if (process.argv[2] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
process.exit(0);
`);
}

function seed(root: string, id: string, phase = "awaiting-go", extra: Record<string, unknown> = {}, models = counsel) {
  const directory = join(root, ".git/caissa", id);
  const packet = join(directory, "deliberation/1/packet");
  mkdirSync(packet, { recursive: true });
  mkdirSync(join(directory, "deliberation/1/evidence"));
  const request = { id, project: root, intent: "Keep a private outline", answers: [], models, trial: false, snapshot: {} };
  const requestBytes = JSON.stringify(request, null, 2) + "\n";
  writeFileSync(join(packet, "request.json"), requestBytes);
  const state = {
    version: 1, id, project: root, revision: 1, phase, requestDigest: createHash("sha256").update(requestBytes).digest("hex"),
    token: "owner-token", host: hostname(), socket: "test-socket", updatedAt: "2026-01-01T00:00:00.000Z", closed: true, ...extra,
  };
  const bytes = JSON.stringify(state, null, 2) + "\n";
  writeFileSync(join(directory, "deliberation.json"), bytes);
  return { directory, bytes, state };
}

test("failed consider before a pane releases the ID for the same retry", async () => {
  const root = project();
  const bin = join(root, "bin");
  const mode = join(root, "mode");
  writeFileSync(mode, "split-fail");
  installHerdr(bin, mode);
  installClients(bin, "ok");
  useEnv(bin);
  const models = join(root, "models.json");
  writeFileSync(models, JSON.stringify(counsel));
  const id = "retry-id";
  const directory = join(root, ".git/caissa", id);
  await expect(discussionMain(["consider", root, "--id", id, "--intent", "Keep a private outline", "--models", models])).rejects.toThrow(/split refused/);
  writeFileSync(mode, "ok");
  const logs: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    await discussionMain(["consider", root, "--id", id, "--intent", "Keep a private outline", "--models", models]);
  } finally { console.log = log; }
  const state = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
  expect(state.phase).toBe("queued");
  expect(state.pane).toBe("p1");
  expect(logs.join("\n")).toContain("queued");
});

test("Git consultation state lives outside the target tree and reuses the same ID claim", async () => {
  const root = project();
  const bin = join(root, "bin"), mode = join(root, "mode"), models = join(root, "models.json");
  writeFileSync(mode, "ok");
  writeFileSync(models, JSON.stringify(counsel));
  installHerdr(bin, mode);
  installClients(bin, "ok");
  const beforeHead = Bun.spawnSync(["/usr/bin/git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
  useEnv(bin);
  const before = Bun.spawnSync(["/usr/bin/git", "-C", root, "status", "--porcelain"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
  await discussionMain(["consider", root, "--id", "outline", "--intent", "Keep a private outline", "--models", models]);
  const state = JSON.parse(readFileSync(join(root, ".git/caissa/outline/deliberation.json"), "utf8"));
  expect(state.phase).toBe("queued");
  expect(Bun.spawnSync(["/usr/bin/git", "-C", root, "status", "--porcelain"], { stdout: "pipe", stderr: "pipe" }).stdout.toString()).toBe(before);
  expect(Bun.spawnSync(["/usr/bin/git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" }).stdout.toString()).toBe(beforeHead);
  expect(existsSync(join(root, "context/changes/outline"))).toBe(false);
  await expect(discussionMain(["consider", root, "--id", "outline", "--intent", "Repeat", "--models", models])).rejects.toThrow(/ID already exists/);
});

test("uncertain pane submission keeps claims and status gives reconciliation", async () => {
  const root = project();
  const bin = join(root, "bin");
  const mode = join(root, "mode");
  writeFileSync(mode, "run-fail");
  installHerdr(bin, mode);
  installClients(bin, "ok");
  useEnv(bin);
  const models = join(root, "models.json");
  writeFileSync(models, JSON.stringify(counsel));
  const id = "uncertain-id";
  const directory = join(root, ".git/caissa", id);
  const errors: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await expect(discussionMain(["consider", root, "--id", id, "--intent", "Keep a private outline", "--models", models])).rejects.toThrow(/run refused/);
  } finally { console.error = error; }
  expect(existsSync(join(directory, "deliberation.json"))).toBe(true);
  expect(existsSync(join(directory, "transition.claim"))).toBe(false);
  const state = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
  expect(state.phase).toBe("queued");
  expect(state.pane).toBe("p1");
  const logs: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await discussionStatus(directory, root, "status"); }
  finally { console.log = log; }
  const status = JSON.parse(logs.join("\n"));
});

test("an existing transition claim is not removed to force clarify", async () => {
  const root = project();
  useEnv(join(root, "bin"));
  const directory = join(root, ".git/caissa", "locked-id");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "transition.claim"), "");
  await expect(discussionMain(["clarify", root, "--id", "locked-id", "--refresh"])).rejects.toThrow();
  expect(existsSync(join(directory, "transition.claim"))).toBe(true);
});

test("clarify prep failure restores the previous revision", async () => {
  const root = project();
  const bin = join(root, "bin");
  const mode = join(root, "mode");
  writeFileSync(mode, "split-fail");
  installHerdr(bin, mode);
  installClients(bin, "ok");
  useEnv(bin);
  const { directory, bytes } = seed(root, "clarify-id");
  await expect(discussionMain(["clarify", root, "--id", "clarify-id", "--refresh"])).rejects.toThrow(/split refused/);
  expect(readFileSync(join(directory, "deliberation.json"), "utf8")).toBe(bytes);
  expect(existsSync(join(directory, "deliberation/1/result.json"))).toBe(false);
  expect(existsSync(join(directory, "deliberation/2"))).toBe(false);
});

// Q11b: closePane persists closed before the controller's own pane dies, and the controller's wake already says clarify --refresh.
test("clarify refuses a closed non-retryable round while its controller still runs", async () => {
  const root = project();
  const bin = join(root, "bin");
  const mode = join(root, "mode");
  writeFileSync(mode, "split-fail");
  installHerdr(bin, mode);
  installClients(bin, "ok");
  useEnv(bin);
  const directory = join(root, ".git/caissa", "live-id");
  const controller = Bun.spawn(["/bin/bash", "-c", `exec -a "bun caissa _consider ${directory} owner-token" sleep 30`], { stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(100);
    const { bytes } = seed(root, "live-id", "blocked", { closed: true, problem: "boom", modelStarted: true, retryable: false, controller: controller.pid });
    await expect(discussionMain(["clarify", root, "--id", "live-id", "--refresh"])).rejects.toThrow(/not confirmed stopped/);
    expect(readFileSync(join(directory, "deliberation.json"), "utf8")).toBe(bytes);
    expect(existsSync(join(directory, "deliberation/2"))).toBe(false);
  } finally { controller.kill("SIGKILL"); }
});

test("error merge keeps newer fields and refuses a foreign token", () => {
  const root = project();
  const { directory } = seed(root, "merge-id", "synthesis", { packetDigest: "old" });
  const path = join(directory, "deliberation.json");
  const newer = JSON.parse(readFileSync(path, "utf8"));
  newer.packetDigest = "newer-digest";
  newer.phase = "synthesis";
  writeFileSync(path, JSON.stringify(newer));
  const merged = recordDiscussionFailure(directory, "owner-token", new Error("stage failed"), false);
  expect(merged.phase).toBe("blocked");
  expect(merged.problem).toBe("stage failed");
  expect(merged.packetDigest).toBe("newer-digest");
  expect(merged.token).toBe("owner-token");
  expect(merged.retryable).toBe(true);
  expect(merged.modelStarted).toBeUndefined();
  const foreign = JSON.parse(readFileSync(path, "utf8"));
  foreign.token = "other-owner";
  foreign.phase = "awaiting-go";
  foreign.packetDigest = "kept";
  delete foreign.problem;
  delete foreign.retryable;
  foreign.updatedAt = "2026-02-02T00:00:00.000Z";
  writeFileSync(path, JSON.stringify(foreign));
  const untouched = recordDiscussionFailure(directory, "owner-token", new Error("stale writer"), true);
  expect(untouched.token).toBe("other-owner");
  expect(untouched.phase).toBe("awaiting-go");
  expect(untouched.packetDigest).toBe("kept");
  expect(untouched.problem).toBeUndefined();
  expect(untouched.updatedAt).toBe("2026-02-02T00:00:00.000Z");
});

test("a local start marker forbids retry when start persistence did not land", () => {
  const root = project();
  const { directory } = seed(root, "started-id", "recon", { packetDigest: "kept" });
  const recorded = recordDiscussionFailure(directory, "owner-token", new Error("save failed after spawn"), true);
  expect(recorded.modelStarted).toBe(true);
  expect(recorded.retryable).toBe(false);
  expect(recorded.phase).toBe("blocked");
  expect(recorded.packetDigest).toBe("kept");
  expect(recorded.problem).toBe("save failed after spawn");
});

test("controller preflight failure is retryable and keeps the claim", async () => {
  const root = project();
  const bin = join(root, "bin");
  installClients(bin, "preflight-fail");
  useEnv(bin);
  const { directory } = seed(root, "preflight-id", "queued", { closed: false });
  await discussionMain(["_consider", directory, "owner-token"]);
  const failed = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
  expect(failed.phase).toBe("blocked");
  expect(failed.retryable).toBe(true);
  expect(failed.modelStarted).toBeUndefined();
  expect(failed.problem).toContain("Cannot verify OMP model catalog/login");
  expect(failed.token).toBe("owner-token");
  expect(existsSync(join(directory, "deliberation/1/controller.claim"))).toBe(true);
});


test("retryable preflight can be clarified only when the controller is stopped, and prep failure still restores it", async () => {
  const root = project();
  const bin = join(root, "bin");
  const mode = join(root, "mode");
  writeFileSync(mode, "split-fail");
  installHerdr(bin, mode);
  installClients(bin, "preflight-fail");
  useEnv(bin);
  const { directory } = seed(root, "again-id", "queued", { closed: false });
  await discussionMain(["_consider", directory, "owner-token"]);
  const blocked = readFileSync(join(directory, "deliberation.json"), "utf8");
  expect(JSON.parse(blocked).retryable).toBe(true);
  installClients(bin, "ok");
  await expect(discussionMain(["clarify", root, "--id", "again-id", "--refresh"])).rejects.toThrow(/split refused/);
  expect(readFileSync(join(directory, "deliberation.json"), "utf8")).toBe(blocked);
  expect(existsSync(join(directory, "deliberation/2"))).toBe(false);
  expect(existsSync(join(directory, "deliberation/1/controller.claim"))).toBe(true);
});

test("a malformed pane identity before submission does not consume a consideration ID", async () => {
  const root = project(), bin = join(root, "bin"), mode = join(root, "mode");
  writeFileSync(mode, "split-invalid");
  installHerdr(bin, mode); installClients(bin, "ok"); useEnv(bin);
  const models = join(root, "models.json");
  writeFileSync(models, JSON.stringify(counsel));
  await expect(discussionMain(["consider", root, "--id", "invalid-pane", "--intent", "outline", "--models", models])).rejects.toThrow();
});

test("a completed consultation does not instruct the operator to mark it blocked", async () => {
  const root = project(); useEnv(join(root, "bin"));
  const { directory } = seed(root, "ready", "awaiting-go", { modelStarted: true });
  const logs: string[] = [], log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await discussionStatus(directory, root, "status"); }
  finally { console.log = log; }
  const status = JSON.parse(logs.join("\n"));
  expect(status.phase).toBe("awaiting-go");
  expect(status.reconciliation).toBeUndefined();
  expect(status.problem).toBeUndefined();
});

test("omp consultation stages, feasibility included, get read-only tools", async () => {
  const root = project(), bin = join(root, "bin");
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }, { selector: "anthropic/claude-haiku-5-5" }] })); process.exit(0); }
const phase = args.at(-1);
console.log(phase.endsWith("sage.prompt.md") ? JSON.stringify({ issues: [] }) : phase.endsWith("synthesis.prompt.md") ? "not json" : ${JSON.stringify(report)});`);
  useEnv(bin);
  const models = { ...counsel, sage: { client: "omp", model: "anthropic/claude-haiku-5-5" } };
  const { directory } = seed(root, "permissions", "queued", { closed: false }, models);
  await discussionMain(["_consider", directory, "owner-token"]);
  expect(readFileSync(join(directory, "deliberation/1/evidence/synthesis.prompt.md"), "utf8")).not.toContain("kryterium dokumentacji");
  for (const phase of ["recon", "sage", "feasibility", "synthesis"]) {
    const { argv } = JSON.parse(readFileSync(join(directory, `deliberation/1/evidence/${phase}.exit.json`), "utf8")) as { argv: string[] };
    expect(argv).toContain("--no-extensions");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("read,glob,grep");
    expect(argv).toContain(join(import.meta.dir, "omp-read-only.yml"));
    expect(argv).not.toContain("--no-tools");
  }
});

function feasibilityRun(name: string, firstReply: string, retryReply: string) {
  const root = project(), bin = join(root, "bin"), mode = join(root, "mode");
  writeFileSync(mode, "ok");
  installHerdr(bin, mode); installClients(bin, "ok");
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
const path = args.at(-1);
console.log(path.endsWith("feasibility.prompt.md") ? ${JSON.stringify(firstReply)} : path.endsWith("feasibility-retry.prompt.md") ? ${JSON.stringify(retryReply)} : path.endsWith("synthesis.prompt.md") ? "not json" : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  return seed(root, name, "queued", { closed: false });
}

test("feasibility accepts a response with every required heading on the first try", async () => {
  const { directory } = feasibilityRun("feas-ok", report, "unused");
  await discussionMain(["_consider", directory, "owner-token"]);
  expect(existsSync(join(directory, "deliberation/1/evidence/feasibility-retry.prompt.md"))).toBe(false);
  expect(readFileSync(join(directory, "deliberation/1/packet/feasibility.md"), "utf8")).toBe(report + "\n");
});

test("feasibility retries once when a heading is missing and keeps the corrected response", async () => {
  const { directory } = feasibilityRun("feas-retry", 'read({"path":"x"})', report);
  await discussionMain(["_consider", directory, "owner-token"]);
  const prompt = readFileSync(join(directory, "deliberation/1/evidence/feasibility-retry.prompt.md"), "utf8");
  expect(prompt).toContain("Your previous response failed validation");
  for (const heading of feasibilityHeadings) expect(prompt).toContain(heading);
  expect(readFileSync(join(directory, "deliberation/1/packet/feasibility.md"), "utf8")).toBe(report + "\n");
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).phase).not.toBe("feasibility");
});

test("feasibility fails the stage after two invalid responses and never writes the raw reply", async () => {
  const bad = "## Constraints\n## Brief\nread({})";
  const { directory } = feasibilityRun("feas-fail", bad, bad);
  await discussionMain(["_consider", directory, "owner-token"]);
  const state = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
  expect(state.phase).toBe("blocked");
  expect(state.problem).toContain("## Verification plan");
  expect(state.problem).toContain("## User decisions");
  expect(existsSync(join(directory, "deliberation/1/packet/feasibility.md"))).toBe(false);
});

test("the required feasibility headings match the response format in references/feasibility.md", () => {
  const section = readFileSync(join(import.meta.dir, "../references/feasibility.md"), "utf8").split("## Answer format")[1]!;
  const listed = [...section.matchAll(/`(## [^`]+)`/g)].map(match => match[1]);
  expect(listed).toEqual(feasibilityHeadings);
});

test("every consultation stage ends its prompt with the response format", async () => {
  const root = project();
  const bin = join(root, "bin");
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
console.log(args.at(-1).endsWith("synthesis.prompt.md") ? "not json" : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  mkdirSync(join(root, "context/changes"), { recursive: true });
  const { directory } = seed(root, "format-id", "queued", { closed: false });
  await discussionMain(["_consider", directory, "owner-token"]);
  const prompt = (stage: string) => readFileSync(join(directory, `deliberation/1/evidence/${stage}.prompt.md`), "utf8").trimEnd();
  const format = (file: string) => "## Answer format" + readFileSync(join(import.meta.dir, "../references", file), "utf8").split("## Answer format")[1]!.trimEnd();
  for (const [stage, file] of [["recon", "pre-go-king.md"], ["feasibility", "feasibility.md"]] as const) {
    expect(prompt(stage), stage).toEndWith(format(file));
    expect(prompt(stage).lastIndexOf("Request and available context"), stage).toBeLessThan(prompt(stage).lastIndexOf("## Answer format"));
  }
  expect(prompt("feasibility").lastIndexOf("## Consultation report: sage.json")).toBeLessThan(prompt("feasibility").lastIndexOf("## Answer format"));
  // A project with 10x changes: the synthesis hears the docs criterion; other stages do not.
  expect(prompt("synthesis")).toContain("acceptance musi mieć kryterium dokumentacji dla ostatniego zadania");
  expect(prompt("synthesis")).toContain("job przed ostatnim nie archiwizuje: \"tenX\": \"partial\"");
  expect(prompt("recon")).not.toContain("kryterium dokumentacji");
  for (const [stage, file] of [["sage", "sage.md"], ["synthesis", "proposal.md"]] as const) {
    const lines = prompt(stage).split("\n");
    expect(prompt(stage), stage).toContain(format(file) + "\nSchemat odpowiedzi");
    expect(lines.at(-2), stage).toStartWith("Schemat odpowiedzi");
    expect(JSON.parse(lines.at(-1)!), stage).toBeObject();
  }
});

test("a finished consultation wakes the recorded king pane with its exit command", async () => {
  const root = project();
  const bin = join(root, "bin");
  const log = join(root, "herdr.log");
  executable(bin, "herdr", `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
console.log(args.at(-1).endsWith("synthesis.prompt.md") ? "not json" : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  const { directory } = seed(root, "wake-id", "queued", { closed: false, kingPane: "king" });
  await discussionMain(["_consider", directory, "owner-token"]);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const prompt = calls.find((args) => args[0] === "agent")!;
  expect(calls[0]).toEqual(["pane", "get", "king"]);
  expect(prompt.slice(0, 3)).toEqual(["agent", "prompt", "king"]);
  expect(prompt[3]).toContain(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).problem);
  expect(prompt[3]).toEndWith(` clarify ${JSON.stringify(root)} --id wake-id --refresh`);
  expect(prompt[3]).not.toContain("resume");
  expect(prompt[3]).not.toContain("Kontroler konsultacji zatrzymał się");
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"))).toMatchObject({ phase: "blocked", modelStarted: true });
  expect(prompt.slice(4)).toEqual(["--wait", "--until", "working", "--timeout", "13000"]);
  expect(JSON.parse(readFileSync(join(directory, "deliberation/1/evidence/wake.json"), "utf8")).woke).toBe(true);
});

test("a ready consultation wakes the king and saves closed before its own pane close kills the controller", async () => {
  const root = project();
  const bin = join(root, "bin");
  const log = join(root, "herdr.log");
  installClients(bin, "ok");
  mkdirSync(join(root, ".agents/skills/local-skill"), { recursive: true });
  writeFileSync(join(root, ".agents/skills/local-skill/SKILL.md"), "---\nname: local-skill\ndescription: Private outlines\n---\nINSTRUCTION-BODY-NOT-IN-INVENTORY");
  // Like real Herdr: closing the controller's own pane kills the controller.
  executable(bin, "herdr", `const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[1] === "get") console.log(JSON.stringify({ result: { pane: { pane_id: args[2], terminal_id: "t1" } } }));
if (args[1] === "process-info") console.log(JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_process_group_id: 100 } } }));
if (args[1] === "close") process.kill(process.ppid, "SIGKILL");`);
  const proposal = { summary: "Private outline", facts: [{ kind: "inference", statement: "The audience is not chosen yet", source: null, quote: null }], preserve: [],
    options: [{ id: "a", description: "Educators", benefits: ["Fits"], costs: ["Narrow"] }, { id: "b", description: "Learners", benefits: ["Wide"], costs: ["Vague"] }],
    recommendation: { optionId: "a", why: "Fits" }, questions: [{ id: "audience", question: "Which audience?", why: "Changes the outline", options: ["Educators", "Learners"], recommended: null }],
    acceptance: [{ id: "scope", requirement: "Private outline" }], sageResponses: [], tools: [], skills: [], mcp: [], brief: null };
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
console.log(args.at(-1).endsWith("synthesis.prompt.md") ? ${JSON.stringify(JSON.stringify(proposal))} : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  const { directory } = seed(root, "ready-wake", "queued", { closed: false, kingPane: "king", pane: "p1", terminal: "t1" });
  const controller = Bun.spawn([process.execPath, launcher, "_consider", directory, "owner-token"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  await controller.exited;
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as string[]).slice(0, 2).join(" "));
  expect(calls.indexOf("agent prompt")).toBeGreaterThan(-1);
  expect(calls.indexOf("agent prompt")).toBeLessThan(calls.indexOf("pane close"));
  expect(JSON.parse(readFileSync(join(directory, "deliberation/1/evidence/wake.json"), "utf8")).woke).toBe(true);
  // Q12b: stop reads the consultation controller's start like the delivery controller's.
  expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"))).toMatchObject({ phase: "needs-decision", closed: true, controller: controller.pid, controllerStart: expect.any(String) });
  const prompt = readFileSync(join(directory, "deliberation/1/evidence/synthesis.prompt.md"), "utf8");
  expect(prompt).not.toContain("never-forward");
  expect(prompt).not.toContain("INSTRUCTION-BODY-NOT-IN-INVENTORY");
});

test("an awaiting-go wake names the same command status shows after the pane closes", async () => {
  const root = project();
  const bin = join(root, "bin");
  const log = join(root, "herdr.log");
  installClients(bin, "ok");
  executable(bin, "herdr", `const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[1] === "get") console.log(JSON.stringify({ result: { pane: { pane_id: args[2], terminal_id: "t1" } } }));
if (args[1] === "process-info") console.log(JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_process_group_id: 100 } } }));
if (args[1] === "close") process.kill(process.ppid, "SIGKILL");`);
  const brief = { goal: "Outline", context: "Private", constraints: [], inputs: [], outputs: ["outline.md"], acceptance: [{ id: "scope", requirement: "Private outline", files: ["outline.md"] }], checks: [] };
  const proposal = { summary: "Private outline", facts: [{ kind: "inference", statement: "The audience is not chosen yet", source: null, quote: null }], preserve: [],
    options: [{ id: "a", description: "Educators", benefits: ["Fits"], costs: ["Narrow"] }, { id: "b", description: "Learners", benefits: ["Wide"], costs: ["Vague"] }],
    recommendation: { optionId: "a", why: "Fits" }, questions: [], acceptance: brief.acceptance, sageResponses: [], tools: [], skills: [], mcp: [], brief };
  executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
console.log(args.at(-1).endsWith("synthesis.prompt.md") ? ${JSON.stringify(JSON.stringify(proposal))} : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  const { directory } = seed(root, "go-wake", "queued", { closed: false, kingPane: "king", pane: "p1", terminal: "t1" }, counsel);
  const controller = Bun.spawn([process.execPath, launcher, "_consider", directory, "owner-token"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  await controller.exited;
  const wake = JSON.parse(readFileSync(join(directory, "deliberation/1/evidence/wake.json"), "utf8")).message as string;
  const command = wake.slice(wake.indexOf("bun "));
  expect(command).toContain(" deliver ");
  expect(command).not.toContain(" close ");
  const logs: string[] = [];
  const logFn = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await discussionStatus(directory, root, "status"); }
  finally { console.log = logFn; }
  const status = JSON.parse(logs.join("\n")) as { next?: string; closed?: boolean };
  expect(status.closed).toBe(true);
  expect(status.next).toBe(command.trim());
});

test("consultation context names the supported worker addons without an inventory", () => {
  const root = project();
  const request: Request = { id: "context", project: root, intent: "Keep a private outline", answers: [], models: counsel as Request["models"], trial: false, snapshot: {} };
  const context = consultationContext(request, root);
  expect(context).toContain('"id":"context"');
  expect(context).toContain("skills from ~/.agents/skills or .agents/skills");
  expect(context).toContain("MCP servers already configured in OMP");
  expect(context).toContain("tools: browser");
  expect(context).not.toContain("inventory");
  expect(context).not.toContain("do pobrania");
});


test("synthesis retries validation once, preserving the error and previous-round diagnosis", async () => {
  for (const succeeds of [true, false]) {
    const root = project(), bin = join(root, "bin"), mode = join(root, "mode");
    writeFileSync(mode, "ok");
    installHerdr(bin, mode);
    installClients(bin, "ok");
    const acceptance = [{ id: "local", requirement: "Private outline exists", files: ["outline.md"] }];
    const proposal = {
      summary: "Private outline", facts: [{ kind: "user", statement: "Private outline", source: "@intent", quote: "Keep a private outline" }],
      preserve: [], options: [{ id: "write", description: "Write", benefits: ["Draft"], costs: ["Work"] }, { id: "wait", description: "Wait", benefits: ["No work"], costs: ["No draft"] }],
      recommendation: { optionId: "write", why: "Requested" }, questions: [], acceptance, sageResponses: [], tools: [], skills: [], mcp: [],
      brief: { goal: "Private outline", context: "Local draft", constraints: [], inputs: [], outputs: ["outline.md"], acceptance, checks: [] },
    };
    const starts = join(root, "starts.jsonl");
    executable(bin, "omp", `const args = process.argv.slice(2);
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
const path = args.at(-1);
require("node:fs").appendFileSync(${JSON.stringify(starts)}, JSON.stringify(path) + "\\n");
console.log(path.endsWith("synthesis-retry.prompt.md") && ${succeeds} ? ${JSON.stringify(JSON.stringify(proposal))} : path.includes("synthesis") ? ${JSON.stringify(JSON.stringify({ ...proposal, recommendation: { optionId: "missing", why: "bad" } }))} : ${JSON.stringify(report)});`);
    executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
    useEnv(bin);
    const { directory, state } = seed(root, "retry", "queued", { closed: false, pane: "p1", terminal: "t1" });
    const second = join(directory, "deliberation/2");
    mkdirSync(join(second, "packet"), { recursive: true });
    mkdirSync(join(second, "evidence"));
    writeFileSync(join(second, "packet/request.json"), readFileSync(join(directory, "deliberation/1/packet/request.json")));
    writeFileSync(join(directory, "deliberation/1/result.json"), JSON.stringify({ phase: "blocked", problem: "Previous diagnosis: invalid option" }));
    writeFileSync(join(directory, "deliberation.json"), JSON.stringify({ ...state, revision: 2 }));
    await discussionMain(["_consider", directory, "owner-token"]);
    expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).phase).toBe(succeeds ? "awaiting-go" : "blocked");
    const calls = readFileSync(starts, "utf8").trim().split("\n").map(line => JSON.parse(line) as string);
    expect(calls.filter(path => path.includes("synthesis")).map(path => path.split("/").at(-1))).toEqual(["synthesis.prompt.md", "synthesis-retry.prompt.md"]);
    expect(calls).toHaveLength(4);
    const prompt = readFileSync(join(second, "evidence/synthesis-retry.prompt.md"), "utf8");
    expect(prompt).toContain("Your previous response failed validation: Recommendation must identify an offered option.");
    expect(prompt).toContain("Previous diagnosis: invalid option");
    expect(prompt).toContain("Do not cite generated consultation files under .git/caissa as observed evidence");
    expect(prompt).not.toContain("Read result.json");
    if (succeeds) {
      expect(JSON.parse(readFileSync(join(second, "packet/proposal.json"), "utf8"))).toEqual(proposal);
      expect(JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).closed).toBe(true);
      const output=spyOn(console,"log").mockImplementation(()=>{});
      try {
        await discussionStatus(directory,root,"status");
        const status=JSON.parse(output.mock.calls[0]![0] as string);
        expect(status.next).toContain(` deliver ${JSON.stringify(root)} --id retry --proposal ${status.digest} `);
        expect(status.next).not.toContain(" close ");
      } finally {output.mockRestore();}
    }
  }
}, 30000);

// Q6, recenzja r2 N1: the stage loop saves its own run object, so a warning only in the disk copy would vanish at the next save.
test("a transient consultation error leaves a warning that survives the end of the consultation", async () => {
  const root = project(), bin = join(root, "bin"), mode = join(root, "mode");
  writeFileSync(mode, "ok");
  installHerdr(bin, mode);
  installClients(bin, "ok");
  const acceptance = [{ id: "local", requirement: "Private outline exists", files: ["outline.md"] }];
  const proposal = {
    summary: "Private outline", facts: [{ kind: "user", statement: "Private outline", source: "@intent", quote: "Keep a private outline" }],
    preserve: [], options: [{ id: "write", description: "Write", benefits: ["Draft"], costs: ["Work"] }, { id: "wait", description: "Wait", benefits: ["No work"], costs: ["No draft"] }],
    recommendation: { optionId: "write", why: "Requested" }, questions: [], acceptance, sageResponses: [], tools: [], skills: [], mcp: [],
    brief: { goal: "Private outline", context: "Local draft", constraints: [], inputs: [], outputs: ["outline.md"], acceptance, checks: [] },
  };
  const marker = join(root, "stalled");
  executable(bin, "omp", `const args = process.argv.slice(2), fs = require("node:fs");
if (args[0] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }
const path = args.at(-1);
if (path.includes("synthesis") && !fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ""); console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Anthropic stream stalled while waiting for the next event" } })); process.exit(1); }
console.log(path.includes("synthesis") ? ${JSON.stringify(JSON.stringify(proposal))} : ${JSON.stringify(report)});`);
  executable(bin, "claude", `if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
console.log(JSON.stringify({ structured_output: { issues: [] } }));`);
  useEnv(bin);
  process.env.CAISSA_TRANSPORT_RETRY_MS = "1";
  try {
    const { directory } = seed(root, "stall", "queued", { closed: false, pane: "p1", terminal: "t1" });
    await discussionMain(["_consider", directory, "owner-token"]);
    const saved = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
    expect(saved.phase).toBe("awaiting-go");
    expect(saved.warnings).toEqual([expect.stringContaining("Anthropic stream stalled while waiting for the next event; ponowienie 1/1 tego samego modelu omp/openai-codex/gpt-6-luna")]);
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      await discussionStatus(directory, root, "status");
      expect(JSON.parse(output.mock.calls[0]![0] as string).warnings).toEqual(saved.warnings);
    } finally { output.mockRestore(); }
  } finally { delete process.env.CAISSA_TRANSPORT_RETRY_MS; }
}, 30000);

test("consultation signals stop the detached model and leave a closed recoverable round", async () => {
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    const root=project(), bin=join(root,"bin"), mode=join(root,"mode");
    writeFileSync(mode,"ok"); installHerdr(bin,mode); installClients(bin,"ok"); useEnv(bin);
    const {directory}=seed(root,"signal","queued",{closed:false,pane:"p1",terminal:"t1",herdrWorkspace:"ws1"});
    const marker=join(root,"model-pid");
    executable(bin,"omp",`if(process.argv[2]==='models'){console.log(JSON.stringify({models:[{selector:'openai-codex/gpt-6-luna'}]}));process.exit(0)}require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));await Bun.sleep(60000);`);
    const controller=Bun.spawn([process.execPath,launcher,"_consider",directory,"owner-token"],{env:{...process.env},stdout:"pipe",stderr:"pipe"});
    try {
      const deadline=Date.now()+10000;
      // The stub creates the marker before writing the pid, so wait for a parsed pid, not for the file.
      const readPid=()=>existsSync(marker)?Number(readFileSync(marker,"utf8")):0;
      while(!(readPid()>0)){if(Date.now()>deadline)throw Error("model did not start");await Bun.sleep(10);}
      const pid=readPid();
      controller.kill(signal); await controller.exited;
      // SIGKILL is asynchronous; the dead model can briefly await OS reaping.
      const deathDeadline=Date.now()+5000;
      while(processAlive(pid) && Date.now()<deathDeadline) await Bun.sleep(10);
      expect(processAlive(pid)).toBe(false);
      expect(JSON.parse(readFileSync(join(directory,"deliberation.json"),"utf8"))).toMatchObject({phase:"blocked",closed:true,reason:"failure"});
      expect(JSON.parse(readFileSync(join(directory,"failure.json"),"utf8")).signal).toBe(signal);
      const log=spyOn(console,"log").mockImplementation(()=>{});
      try {
        await discussionStatus(directory,root,"status");
        expect(JSON.parse(log.mock.calls[0]![0] as string).next).toContain("clarify");
      } finally {log.mockRestore();}
    } finally {controller.kill("SIGKILL");}
  }
}, 60000);
