import "./test-home.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
// Platform-timer integration: fake timers cannot prove that an OS process group and its descendants stop.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { agentArgs, agentJSON, createPane, invokeAgent, observedController, readReportOutcome, runProcess, transportFailure, transportRetryMs, type Usage } from "./runtime.ts";
import reportTools from "./omp-report-tools.ts";
import checkGuard, { checkGuardEnv, checkGuardMarker } from "./omp-check-guard.ts";
import { queenResultSchema, validateWorkerOutcome, workerOutcomeSchema } from "./work.ts";
import { reviewSchema } from "./delivery.ts";
import { mapsSchema } from "./maps.ts";
import { proposalSchema, sageSchema } from "./proposal.ts";

const roots: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  delete process.env.CAISSA_TRANSPORT_RETRY_MS;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "caissa-process-"));
  roots.push(root);
  mkdirSync(join(root, "evidence"));
  return root;
}
function executable(root: string, name: string, code: string) {
  const path = join(root, name);
  writeFileSync(path, `#!${process.execPath}\n${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("writable workers get a noninteractive shell; read-only roles do not", () => {
  const claude = { client: "claude" as const, model: "haiku" };
  const omp = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  const claudeWrite = agentArgs(claude, "prompt.md", "task", true);
  const claudeRead = agentArgs(claude, "prompt.md", "task");
  const ompWrite = agentArgs(omp, "prompt.md", "task", true);
  const ompRead = agentArgs(omp, "prompt.md", "task");
  expect(claudeWrite.slice(claudeWrite.indexOf("--permission-mode"), claudeWrite.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "bypassPermissions"]);
  expect(claudeWrite).toContain("--dangerously-skip-permissions");
  expect(claudeWrite[claudeWrite.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write,Edit,Bash");
  expect(claudeRead).not.toContain("--permission-mode");
  expect(claudeRead).not.toContain("--dangerously-skip-permissions");
  expect(claudeRead[claudeRead.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
  expect(ompWrite[ompWrite.indexOf("--tools") + 1]).toBe("read,glob,grep,write,edit,bash");
  expect(ompWrite).toContain("--auto-approve");
  expect(ompWrite).toContain("--mode");
  expect(ompRead[ompRead.indexOf("--tools") + 1]).toBe("read,glob,grep");
  expect(ompRead).not.toContain("--auto-approve");
  expect(ompRead).not.toContain("bash");
  for (const args of [claudeRead, claudeWrite]) expect(args[args.indexOf("--mcp-config") + 1]).toBe('{"mcpServers":{}}');
});

// T354 sciezka-faza1 (client project, 2026-11-20): native Claude turns --json-schema into a tool and the API answered
// "400 tools.1.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level"; brief-tools-2 (2026-10-16): "input_schema.type: Field required".
test("every role schema reaches native Claude with an object root and no combinator at the top; omp argv carries no schema", () => {
  const claude = { client: "claude" as const, model: "haiku" };
  const brief = { acceptance: [{ id: "a", requirement: "first" }, { id: "b", requirement: "second" }] } as Parameters<typeof reviewSchema>[1];
  const roles: [string, object, boolean][] = [["queen", queenResultSchema, false], ["arbiter", reviewSchema("digest", brief), false], ["worker", workerOutcomeSchema, true], ["maps", mapsSchema, true], ["sage", sageSchema, false], ["synthesis", proposalSchema, false]];
  for (const [role, schema, writable] of roles) {
    const args = agentArgs(claude, "prompt.md", "task", writable, schema);
    const sent = JSON.parse(args[args.indexOf("--json-schema") + 1]) as Record<string, unknown>;
    expect([role, sent.type, ["anyOf", "oneOf", "allOf"].filter((key) => key in sent)]).toEqual([role, "object", []]);
    if (!("anyOf" in schema)) expect([role, sent]).toEqual([role, schema as Record<string, unknown>]);
  }
  const queenArgs = agentArgs(claude, "prompt.md", "task", false, queenResultSchema);
  const queen = JSON.parse(queenArgs[queenArgs.indexOf("--json-schema") + 1]) as { properties: object };
  expect(Object.keys(queen.properties).sort()).toEqual(["missing", "rationale", "reason", "status", "tasks"]);
  const omp = { client: "omp" as const, model: "anthropic/claude-sonnet-5-5" };
  const ompQueen = agentArgs(omp, "prompt.md", "task", false, queenResultSchema, "none");
  expect(ompQueen).toEqual(agentArgs(omp, "prompt.md", "task", false, { type: "object" }, "none"));
  expect(ompQueen).not.toContain("--json-schema");
});

// S-10 (client-app, 2026-10-23): lint/test/build went to the background and the --print turn ended with "Waiting for the check job", no JSON.
test("omp workers run every command in the foreground", () => {
  const config = Bun.YAML.parse(readFileSync(join(import.meta.dir, "omp-worker.yml"), "utf8")) as { async: { enabled: boolean }; bash: { autoBackground: { enabled: boolean } } };
  expect([config.async.enabled, config.bash.autoBackground.enabled]).toEqual([false, false]);
});

test("worker tools extend only writable omp stages and preserve the rest of argv", async () => {
  const root = directory();
  executable(root, "omp", "console.log(JSON.stringify(process.argv.slice(2)));");
  process.env.PATH = root;
  const model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  for (const prewalkInto of [undefined, "zai/glm-5.3-flash"]) {
    const worker = { ...model, ...(prewalkInto ? { prewalkInto } : {}) };
    const invoke = async (additionalTools?: string[]): Promise<string[]> => JSON.parse(await invokeAgent({
      directory: root, label: "worker", cwd: root, model: worker, writable: true, instructions: "task", additionalTools,
    }));
    const base = await invoke();
    const expected = ["--print", "--mode", "json", "--model", model.model, "--thinking", "low", "--no-title",
      "--config", join(import.meta.dir, "omp-no-model-fallback.yml"),
      "--config", join(import.meta.dir, "omp-worker.yml"), "--config", join(root, "worker.worker.yml"),
      "--tools", `read,glob,grep,write,edit,bash${prewalkInto ? ",todo" : ""}`,
      ...(prewalkInto ? ["--prewalk", "--prewalk-into", prewalkInto] : ["--no-prewalk"]),
      "--auto-approve", "--", "@" + join(root, "evidence/worker.prompt.md")];
    expect(JSON.stringify(base)).toBe(JSON.stringify(expected));
    const empty = await invoke([]);
    const extended = await invoke(["browser"]);
    const index = base.indexOf("--tools") + 1;
    expect(base[index]).toBe(`read,glob,grep,write,edit,bash${prewalkInto ? ",todo" : ""}`);
    expect(empty).toEqual(base);
    expect(extended).toEqual(base.map((arg, i) => i === index ? `${arg},eval` : arg));
  }
  expect(existsSync(join(root, "worker.worker.yml"))).toBe(false);
});

test("brief additions leave queen, arbiter and consultation argv byte-identical", async () => {
  const root = directory();
  executable(root, "omp", "console.log('finished');");
  process.env.PATH = root;
  for (const [label, tools] of [["queen-0", "none"], ["feasibility", "none"], ["arbiter-0", "default"], ["queen-looking-read-only", "default"], ["recon", "default"], ["sage", "default"], ["synthesis", "default"]] as const) {
    await invokeAgent({ directory: root, label, tools, cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: 'Brief: {"tools":["browser"]}', additionalTools: ["browser"], skills: ["not-available"], mcp: ["not-available"] });
    const { argv } = JSON.parse(readFileSync(join(root, `evidence/${label}.exit.json`), "utf8")) as { argv: string[] };
    const expected = [join(root, "omp"), "--print", "--mode", "json", "--model", "openai-codex/gpt-6-luna", "--thinking", "low", "--no-title",
      "--config", join(import.meta.dir, "omp-no-model-fallback.yml"),
      ...(tools === "none"
        ? ["--no-tools", "--no-extensions", "--config", join(import.meta.dir, "omp-read-only.yml")]
        : ["--tools", "read,glob,grep", "--no-extensions", "--config", join(import.meta.dir, "omp-read-only.yml")]),
      "--no-prewalk", ...(tools === "none" ? [] : ["--", "@" + join(root, `evidence/${label}.prompt.md`)])];
    expect(JSON.stringify(argv)).toBe(JSON.stringify(expected));
  }
});

test("native Claude rejects additional worker tools without starting its process", async () => {
  const root = directory(), marker = join(root, "started");
  executable(root, "claude", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started"); console.log("done");`);
  process.env.PATH = root;
  const model = { client: "claude" as const, model: "haiku" };
  await expect(invokeAgent({ directory: root, label: "worker", cwd: root, model, writable: true, instructions: "task", additionalTools: ["browser"] })).rejects.toThrow("native claude");
  expect(existsSync(marker)).toBe(false);
  expect(agentArgs(model, "prompt.md", "task", true, undefined, "default", [])).toEqual(agentArgs(model, "prompt.md", "task", true));
});

test("worker skill selection is exact and temporary; invalid names cannot launch a client", async () => {
  const root = directory(), marker = join(root, "started");
  const skill = join(root, ".agents/skills/local-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: local-skill\ndescription: Local test skill\n---\nUse locally.\n");
  executable(root, "omp", `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "started"); const args=process.argv.slice(2); const configs=args.flatMap((arg,i)=>arg==="--config"?[args[i+1]]:[]); console.log(fs.readFileSync(configs.at(-1),"utf8"));`);
  process.env.PATH = root;
  const options = { directory: root, label: "worker", cwd: root, model: { client: "omp" as const, model: "openai-codex/gpt-6-luna" }, writable: true, instructions: "task" };
  const config = JSON.parse(await invokeAgent({ ...options, skills: ["local-skill"], additionalTools: ["browser"] }));
  expect(config.skills.includeSkills).toEqual(["skrypty", "local-skill"]);
  expect(config.skills.customDirectories).toContain(join(root, ".agents/skills"));
  expect(config.browser.enabled).toBe(true);
  expect(config.extensions).toHaveLength(1);
  expect(config.extensions[0]).toEndWith("/.omp/agent/extensions/herdr-omp-agent-state.ts");
  expect(existsSync(join(root, "worker.worker.yml"))).toBe(false);
  rmSync(marker);
  for (const skills of [["missing-skill"], ["local-skill", "local-skill"], ["skrypty"], ["*"], ["../local-skill"]]) {
    await expect(invokeAgent({ ...options, skills })).rejects.toThrow();
    expect(existsSync(marker)).toBe(false);
  }
});

test("selected MCP definitions stay private, isolate package discovery and are cleaned on failure", async () => {
  const root = directory(), bin = join(root, "bin");
  mkdirSync(bin);
  for (const dir of ["discovery", "config", "mcp"]) mkdirSync(join(root, "src", dir), { recursive: true });
  writeFileSync(join(root, "src/discovery/index.ts"), "export const initializeWithSettings = () => () => {};");
  writeFileSync(join(root, "src/config/settings.ts"), "export const Settings = {loadReadOnly: async () => ({})};");
  writeFileSync(join(root, "src/mcp/config.ts"), `export const loadAllMCPConfigs = async () => ({configs: {chosen: {command:"local-server",env:{TOKEN:"private-test-value"}},ambient: {command:"unwanted"}}});`);
  executable(bin, "omp", `const fs=require("node:fs"),path=require("node:path"),args=process.argv.slice(2); const roots=args.flatMap((arg,i)=>arg==="--extension"?[args[i+1]]:[]); const root=roots.at(-1); const mcp=JSON.parse(fs.readFileSync(path.join(root,".mcp.json"),"utf8")); if(mcp.mcpServers.chosen.env.TOKEN!=="private-test-value")process.exit(9); console.log(JSON.stringify({names:Object.keys(mcp.mcpServers),mode:fs.statSync(path.join(root,".mcp.json")).mode&511,roots})); if(process.env.FAIL_MCP)process.exit(7);`);
  process.env.PATH = bin;
  const options = { directory: root, label: "worker", cwd: root, model: { client: "omp" as const, model: "openai-codex/gpt-6-luna" }, writable: true, instructions: "task", mcp: ["chosen"] };
  const result = JSON.parse(await invokeAgent(options));
  expect(result.names).toEqual(["chosen"]);
  expect(result.mode).toBe(0o600);
  expect(result.roots[0]).toEndWith("/.omp/agent/extensions/herdr-omp-agent-state.ts");
  expect(existsSync(result.roots[1])).toBe(false);
  const evidence = readFileSync(join(root, "evidence/worker.exit.json"), "utf8") + readFileSync(join(root, "calls.jsonl"), "utf8");
  expect(evidence).not.toContain("private-test-value");
  expect(evidence).toContain("--no-extensions");
  await expect(invokeAgent({ ...options, env: { ...process.env, FAIL_MCP: "1" } })).rejects.toThrow("exited 7");
  expect(readdirSync(root).filter(name => name.startsWith("worker-mcp-"))).toEqual([]);
  await expect(invokeAgent({ ...options, mcp: ["missing"] })).rejects.toThrow("Unknown brief mcp");
});

const reportExtension = join(import.meta.dir, "omp-report-tools.ts");
const guardExtension = join(import.meta.dir, "omp-check-guard.ts");
const reportStub = `const fs=require("node:fs"),args=process.argv.slice(2);const configs=args.flatMap((a,i)=>a==="--config"?[args[i+1]]:[]);let extensions=null;try{extensions=JSON.parse(fs.readFileSync(configs.at(-1),"utf8")).extensions}catch{}
console.log(JSON.stringify({args,extensions,env:process.env.CAISSA_REPORT_OUTCOME_PATH??null,kept:process.env.KEPT??null}));`;

test("report buttons and the check guard load only for omp workers and docs on a writable turn, by both extension routes", async () => {
  const root = directory(), bin = join(root, "bin");
  mkdirSync(bin);
  for (const dir of ["discovery", "config", "mcp"]) mkdirSync(join(root, "src", dir), { recursive: true });
  writeFileSync(join(root, "src/discovery/index.ts"), "export const initializeWithSettings = () => () => {};");
  writeFileSync(join(root, "src/config/settings.ts"), "export const Settings = {loadReadOnly: async () => ({})};");
  writeFileSync(join(root, "src/mcp/config.ts"), `export const loadAllMCPConfigs = async () => ({configs: {chosen: {command:"local-server"}}});`);
  executable(bin, "omp", reportStub);
  executable(bin, "claude", reportStub);
  process.env.PATH = bin;
  const herdr = join(homedir(), ".omp/agent/extensions/herdr-omp-agent-state.ts");
  const run = async (extra: Partial<Parameters<typeof invokeAgent>[0]>) => JSON.parse(await invokeAgent({
    directory: root, label: "w", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "task", env: { ...process.env, KEPT: "yes" }, ...extra,
  }));
  const extensionsOf = (args: string[]) => args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : []);

  for (const role of ["worker", "docs"]) {
    const plain = await run({ role, writable: true });
    expect(plain.extensions.map((path: string) => path.split("/").at(-1))).toEqual(["herdr-omp-agent-state.ts", "omp-report-tools.ts", "omp-check-guard.ts"]);
    expect(plain.extensions.slice(1)).toEqual([reportExtension, guardExtension]);
    expect(plain.env).toBe(join(root, "evidence/w.outcome.json"));
    expect(plain.kept).toBe("yes");
    expect(plain.args[plain.args.indexOf("--tools") + 1]).toBe("read,glob,grep,write,edit,bash");
    expect(plain.args).not.toContain("--no-extensions");
    const mcp = await run({ role, writable: true, mcp: ["chosen"] });
    expect(plain.env).toBe(mcp.env);
    expect(mcp.args).toContain("--no-extensions");
    expect(extensionsOf(mcp.args).slice(0, 3)).toEqual([herdr, reportExtension, guardExtension]);
    expect(extensionsOf(mcp.args)).toHaveLength(4);
    expect(mcp.extensions.at(-1)).toBe(guardExtension);
    expect(mcp.args[mcp.args.indexOf("--tools") + 1]).toBe("read,glob,grep,write,edit,bash");
  }

  const withoutButtons = [
    { role: "maps", writable: true }, { writable: true }, { role: "worker", label: "w-report" }, { role: "worker", tools: "none" as const },
    { role: "arbiter", tools: "default" as const }, { role: "worker", writable: true, model: { client: "claude" as const, model: "haiku" } },
  ];
  for (const extra of withoutButtons) {
    const result = await run(extra);
    expect(result.env).toBeNull();
    expect(JSON.stringify([result.args, result.extensions])).not.toMatch(/omp-report-tools|omp-check-guard/);
  }
  expect((await run({ role: "maps", writable: true, mcp: ["chosen"] })).args.filter((arg: string) => arg === reportExtension || arg === guardExtension)).toEqual([]);
});

test("each call reads only its own result: stale files go, a rate-limit fallback has its own file", async () => {
  const root = directory();
  const limited = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorStatus: 429, errorMessage: "429 usage limit" } });
  executable(root, "omp", `const fs=require("node:fs"),p=process.env.CAISSA_REPORT_OUTCOME_PATH;
if(process.argv.includes("openai-codex/gpt-6-luna")){fs.writeFileSync(p,JSON.stringify({from:"primary"}));console.log(${JSON.stringify(limited)});process.exit(1);}
fs.writeFileSync(p,JSON.stringify({from:"fallback"}));console.log(p);`);
  process.env.PATH = root;
  const evidence = (name: string) => join(root, "evidence", name);
  const options = { directory: root, label: "w", cwd: root, role: "worker", writable: true, instructions: "task", model: { client: "omp" as const, model: "openai-codex/gpt-6-luna", fallback: { client: "omp" as const, model: "zai/glm-5.3-flash" } } };
  expect(await invokeAgent(options)).toBe(evidence("w-fallback.outcome.json"));
  expect(existsSync(evidence("w.outcome.json"))).toBe(false);
  expect(readReportOutcome(root, "w")).toEqual({ from: "fallback" });
  writeFileSync(evidence("w-report.outcome.json"), JSON.stringify({ from: "other label" }));
  expect(readReportOutcome(root, "w")).toEqual({ from: "fallback" });
  // A later call under the same label starts clean: nothing it did not press may be read.
  executable(root, "omp", `console.log("no button");`);
  expect(await invokeAgent(options)).toBe("no button");
  expect(readReportOutcome(root, "w")).toBeUndefined();
  expect(readReportOutcome(root, "w-report")).toEqual({ from: "other label" });
});

test("the buttons record one validated outcome that validateWorkerOutcome accepts, and a second press cannot replace it", async () => {
  const root = directory(), path = join(root, "outcome.json");
  const tools = new Map<string, { loadMode: string; execute: (id: string, params: Record<string, unknown>) => { isError?: boolean; content: { text: string }[] } }>();
  const load = (value?: string) => {
    tools.clear();
    if (value === undefined) delete process.env.CAISSA_REPORT_OUTCOME_PATH; else process.env.CAISSA_REPORT_OUTCOME_PATH = value;
    (reportTools as (pi: unknown) => void)({ registerTool: (tool: { name: string; loadMode: string; execute: never }) => tools.set(tool.name, tool) });
  };
  const original = process.env.CAISSA_REPORT_OUTCOME_PATH;
  try {
    load();
    expect(tools.size).toBe(0);
    load(path);
    expect([...tools.keys()].sort()).toEqual(["oddaj_blokade", "oddaj_gotowe"]);
    expect([...tools.values()].map(tool => tool.loadMode)).toEqual(["essential", "essential"]);
    const ready = { report: "Zrobione.", realRun: { status: "tak", details: "  Uruchomiono   komendę.  " }, selfCheck: ["Otwórz stronę."] };
    for (const bad of [{ ...ready, report: "  " }, { ...ready, realRun: { status: "ready", details: "x" } }, { ...ready, realRun: undefined }, { ...ready, selfCheck: [] }, { ...ready, selfCheck: ["a", "b", "c", "d"] }, { ...ready, selfCheck: [" "] }]) {
      expect(tools.get("oddaj_gotowe")!.execute("1", bad).isError).toBe(true);
      expect(existsSync(path)).toBe(false);
    }
    expect(tools.get("oddaj_blokade")!.execute("2", { report: "Stop.", reason: " " }).isError).toBe(true);
    expect(existsSync(path)).toBe(false);
    for (const bad of [{ report: "x", reason: "x" }, { report: "unused", reason: "unused" }, { report: "Brakuje klucza do API", reason: "x" }, { report: "x", reason: "Brakuje klucza do API" }, { report: "123 ! ?", reason: "Brakuje klucza do API" }]) {
      expect(tools.get("oddaj_blokade")!.execute("2", bad).isError).toBe(true);
      expect(existsSync(path)).toBe(false);
    }
    expect(tools.get("oddaj_gotowe")!.execute("3", ready).isError).toBeUndefined();
    expect(validateWorkerOutcome(JSON.parse(readFileSync(path, "utf8")))).toEqual({ status: "ready", report: "Zrobione.", reason: null, realRun: { status: "tak", details: "Uruchomiono komendę." }, selfCheck: ["Otwórz stronę."] });
    const first = readFileSync(path, "utf8");
    for (const [name, params] of [["oddaj_gotowe", ready], ["oddaj_blokade", { report: "Brakuje klucza do API.", reason: "brak sekretu do API" }]] as const) {
      expect(tools.get(name)!.execute("4", params).isError).toBe(true);
    }
    expect(readFileSync(path, "utf8")).toBe(first);
    expect(readdirSync(root).filter(name => name !== "evidence")).toEqual(["outcome.json"]);
    // A fresh session pointed at an existing file (second process, same label) is refused too.
    load(path);
    expect(tools.get("oddaj_blokade")!.execute("5", { report: "Brakuje klucza do API.", reason: "brak sekretu do API" }).isError).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(first);
    rmSync(path);
    load(path);
    expect(tools.get("oddaj_blokade")!.execute("6", { report: "Brakuje klucza do API.", reason: "brak sekretu do API" }).isError).toBeUndefined();
    expect(validateWorkerOutcome(JSON.parse(readFileSync(path, "utf8")))).toEqual({ status: "blocked", report: "Brakuje klucza do API.", reason: "brak sekretu do API" });
  } finally {
    if (original === undefined) delete process.env.CAISSA_REPORT_OUTCOME_PATH; else process.env.CAISSA_REPORT_OUTCOME_PATH = original;
  }
});

// T486 (client-app, 2026-12-02..04): full lint and test:db several times and the race test 15 times in worker calls, three timeouts.
test("the check guard lets each full check command run once per call and blocks a repeat with the first run's tail", () => {
  type Handler = (event: Record<string, unknown>) => { block?: boolean; reason?: string } | undefined;
  const original = process.env[checkGuardEnv];
  const load = (value?: string) => {
    const handlers = new Map<string, Handler>();
    if (value === undefined) delete process.env[checkGuardEnv]; else process.env[checkGuardEnv] = value;
    (checkGuard as (pi: unknown) => void)({ on: (name: string, handler: Handler) => handlers.set(name, handler) });
    return handlers;
  };
  try {
    expect(load().size).toBe(0);
    expect(load("not json").size).toBe(0);
    expect(load("[]").size).toBe(0);
    const on = load(JSON.stringify([{ name: "lint", argv: ["npm", "run", "lint"] }, { name: "test-db", argv: ["bash", "-c", "source scripts/slot.sh; npx supabase db reset && npm run test:db"] }]));
    let id = 0;
    const bash = (command: string, result?: string) => {
      const call = String(++id), verdict = on.get("tool_call")!({ type: "tool_call", toolName: "bash", toolCallId: call, input: { command } });
      if (!verdict?.block && result !== undefined) on.get("tool_result")!({ type: "tool_result", toolName: "bash", toolCallId: call, content: [{ type: "text", text: result }], isError: false });
      return verdict;
    };
    expect(bash("npm run lint 2>&1 | tail -20", "src/a.ts: 1 problem\n\n[exit code 1]")).toBeUndefined();
    // A targeted run, another tool or a narrowed command is never blocked.
    expect(bash("npm run lint -- src/a.ts", "ok")).toBeUndefined();
    expect(on.get("tool_call")!({ type: "tool_call", toolName: "read", toolCallId: "r", input: { path: "npm run lint" } })).toBeUndefined();
    expect(bash("RACE_ONLY=24 npm run test:db", "ok")).toBeUndefined();
    const repeat = bash("cd /work && (time npm run lint) > /tmp/lint.log 2>&1");
    expect(repeat?.block).toBe(true);
    expect(repeat?.reason).toStartWith(`${checkGuardMarker} \`npm run lint\` (check lint) already ran in full in this call`);
    expect(repeat?.reason).toContain("$ npm run lint\nsrc/a.ts: 1 problem\n\n[exit code 1]");
    // A run cut short by the bash tool's own deadline does not use up the one full run; a finished one does, for every command of a sh -c check.
    expect(bash("npx supabase db reset && npm run test:db", "partial\n\n[Command timed out after 300 seconds]")).toBeUndefined();
    expect(bash("npx supabase db reset && npm run test:db", "42 passed")).toBeUndefined();
    expect(bash("npx supabase db reset")?.reason).toContain("`npx supabase db reset` (check test-db)");
    expect(bash("npm run test:db; npm run lint")?.reason).toContain("`npm run test:db` (check test-db), `npm run lint` (check lint)");
    // A fresh call (a new omp process) starts with its own budget.
    const next = load(JSON.stringify([{ name: "lint", argv: ["npm", "run", "lint"] }]));
    expect(next.get("tool_call")!({ type: "tool_call", toolName: "bash", toolCallId: "1", input: { command: "npm run lint" } })).toBeUndefined();
  } finally {
    if (original === undefined) delete process.env[checkGuardEnv]; else process.env[checkGuardEnv] = original;
  }
});

test("role thinking overrides schema defaults", () => {
  const model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  for (const schema of [undefined, { type: "object" }]) {
    const defaults = agentArgs(model, "prompt.md", "task", false, schema);
    expect(defaults[defaults.indexOf("--thinking") + 1]).toBe(schema ? "medium" : "low");
    for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const) {
      const args = agentArgs({ ...model, thinking }, "prompt.md", "task", false, schema);
      expect(args[args.indexOf("--thinking") + 1]).toBe(thinking);
    }
  }
});

test("unavailable process observation leaves the controller unknown rather than stopped", () => {
  const saved = { HERDR_ENV: process.env.HERDR_ENV, HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH };
  const root = directory();
  executable(root, "ps", "process.exit(0)");
  process.env.PATH = root;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = join(root, "socket");
  const observation = spyOn(Bun, "spawnSync").mockImplementation(() => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); });
  try {
    expect(observedController({ host: hostname(), socket: process.env.HERDR_SOCKET_PATH, token: "controller-token", controller: process.pid }, root)).toBe("unknown");
    expect(observation).toHaveBeenCalledTimes(1);
  } finally {
    observation.mockRestore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("cancellation kills an observed descendant group, preserves logs and never retries", async () => {
  const root = directory();
  const marker = join(root, "late-write"), stderr = join(root, "evidence/hang.stderr"), readyPath = join(root, "ready");
  const client = join(root, "omp");
  writeFileSync(client, `#!/bin/sh\nprintf 'started\\n'\n(/bin/sleep 10; printf escaped > ${JSON.stringify(marker)}) &\nprintf 'child=%s\\n' "$!" >&2\nprintf '%s' "$!" > ${JSON.stringify(readyPath + ".tmp")}\n/bin/mv ${JSON.stringify(readyPath + ".tmp")} ${JSON.stringify(readyPath)}\nwait\n`);
  chmodSync(client, 0o755);
  process.env.PATH = root;
  const cancellation = new AbortController();
  let childPid = 0;
  const ready = watch(root, () => {
    if (!existsSync(readyPath)) return;
    childPid = Number(readFileSync(readyPath, "utf8"));
    ready.close();
    cancellation.abort("descendant is running");
  });
  try {
    await expect(invokeAgent({ directory: root, label: "hang", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna", timeoutMs: 5000 }, instructions: "test", signal: cancellation.signal })).rejects.toThrow("cancellation");
  } finally { ready.close(); }
  expect(childPid).toBeGreaterThan(0);
  const exit = JSON.parse(readFileSync(join(root, "evidence/hang.exit.json"), "utf8"));
  expect(exit.problem).toContain("hang.stdout");
  expect(readFileSync(stderr, "utf8")).toContain(`child=${childPid}`);
  // SIGKILL is real; allow the OS reaper to remove the now-orphaned child PID.
  await Bun.sleep(1000);
  expect(existsSync(marker)).toBe(false);
  expect(() => process.kill(exit.pid, 0)).toThrow();
  expect(() => process.kill(childPid, 0)).toThrow();
});

test("agent deadline terminates its native process without a readiness assumption", async () => {
  const root = directory();
  const client = join(root, "omp");
  writeFileSync(client, "#!/bin/sh\nexec /bin/sleep 10\n");
  chmodSync(client, 0o755);
  process.env.PATH = root;
  await expect(invokeAgent({ directory: root, label: "deadline", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna", timeoutMs: 100 }, instructions: "test" })).rejects.toThrow("timeout");
  const exit = JSON.parse(readFileSync(join(root, "evidence/deadline.exit.json"), "utf8"));
  expect(() => process.kill(exit.pid, 0)).toThrow();
});

test("a timer firing after sleep keeps the group until awake time reaches the limit", async () => {
  const root = directory();
  const readyPath = join(root, "ready"), releasePath = join(root, "release");
  let now = 0;
  let callback: (() => void) | undefined;
  let delay = 0;
  let pid = 0;
  let resolveStart: (value: number) => void = () => {};
  let resolveUp: () => void = () => {};
  let resolveContinued: () => void = () => {};
  const started = new Promise<number>((resolve) => { resolveStart = resolve; });
  const up = new Promise<void>((resolve) => { resolveUp = resolve; });
  const continued = new Promise<void>((resolve) => { resolveContinued = resolve; });
  const watcher = watch(root, () => {
    if (!existsSync(readyPath)) return;
    const text = readFileSync(readyPath, "utf8");
    if (text === "up") resolveUp();
    if (text === "continued") resolveContinued();
  });
  const running = runProcess({
    argv: [process.execPath, "-e", `const fs = require("node:fs"); const watcher = fs.watch(${JSON.stringify(root)}, () => { if (!fs.existsSync(${JSON.stringify(releasePath)})) return; watcher.close(); fs.writeFileSync(${JSON.stringify(readyPath)}, "continued"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }); fs.writeFileSync(${JSON.stringify(readyPath)}, "up");`],
    cwd: root, stdout: join(root, "out"), stderr: join(root, "err"), timeoutMs: 5_000,
    awake: {
      nowMs: () => now,
      arm(next, delayMs) {
        callback = next;
        delay = delayMs;
        return () => { if (callback === next) callback = undefined; };
      },
    },
    onStart: (value) => resolveStart(value),
  });
  const settled = running.then(() => "resolved" as const, (error: unknown) => error);
  try {
    const first = await Promise.race([started, settled]);
    if (typeof first !== "number") throw first instanceof Error ? first : new Error("process ended before start");
    pid = first;
    if (existsSync(readyPath) && readFileSync(readyPath, "utf8") === "up") resolveUp();
    await up;
    expect(delay).toBe(5_000);
    if (!callback) throw new Error("deadline was not armed");
    callback();
    expect(delay).toBe(5_000);
    writeFileSync(releasePath, "go");
    await continued;
    expect(() => process.kill(pid, 0)).not.toThrow();
    now = 4_999;
    callback();
    expect(delay).toBe(1);
    now = 5_000;
    callback();
    const failure = await settled;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("timeout after 5000ms");
    expect((failure as Error).message).toContain("No automatic retry");
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    watcher.close();
    if (pid > 0) { try { process.kill(-pid, "SIGKILL"); } catch { /* already reaped */ } }
  }
});

test("cancellation still kills the group before the awake deadline", async () => {
  const root = directory();
  let callback: (() => void) | undefined;
  let pid = 0;
  let resolveStart: (value: number) => void = () => {};
  const started = new Promise<number>((resolve) => { resolveStart = resolve; });
  const cancellation = new AbortController();
  const running = runProcess({
    argv: [process.execPath, "-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);"],
    cwd: root, stdout: join(root, "out"), stderr: join(root, "err"), timeoutMs: 5_000,
    signal: cancellation.signal,
    awake: {
      nowMs: () => 0,
      arm(next) {
        callback = next;
        return () => { if (callback === next) callback = undefined; };
      },
    },
    onStart: (value) => resolveStart(value),
  });
  try {
    pid = await started;
    cancellation.abort("stop");
    await expect(running).rejects.toThrow("cancellation");
    expect(callback).toBeUndefined();
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    if (pid > 0) { try { process.kill(-pid, "SIGKILL"); } catch { /* already reaped */ } }
  }
});

test("onStart failure terminates the already-started process instead of hanging", async () => {
  const root = directory();
  let pid = 0;
  const started = Date.now();
  await expect(runProcess({ argv: [process.execPath, "-e", "await Bun.sleep(10000)"], cwd: root, stdout: join(root, "out"), stderr: join(root, "err"), timeoutMs: 5000, onStart: (value) => { pid = value; throw new Error("state write failed"); } })).rejects.toThrow("state write failed");
  expect(Date.now() - started).toBeLessThan(4000);
  expect(() => process.kill(pid, 0)).toThrow();
});

test("missing executable fails without marking a model as started", async () => {
  const root = directory();
  let started = false;
  await expect(runProcess({ argv: [join(root, "missing")], cwd: root, stdout: join(root, "out"), stderr: join(root, "err"), timeoutMs: 500, onStart: () => { started = true; } })).rejects.toThrow();
  expect(started).toBe(false);
});

test("successful parent exit also cleans up surviving children", async () => {
  const root = directory();
  const marker = join(root, "orphan-write");
  const script = executable(root, "parent", `const child = Bun.spawn([${JSON.stringify(process.execPath)}, '-e', ${JSON.stringify(`await Bun.sleep(500); await Bun.write(${JSON.stringify(marker)}, 'orphan');`)}], {stdout:'ignore',stderr:'ignore'}); child.unref(); console.log('complete');`);
  const result = await runProcess({ argv: [script], cwd: root, stdout: join(root, "out"), stderr: join(root, "err"), timeoutMs: 1000 });
  expect(result.exit).toBe(0);
  await Bun.sleep(650);
  expect(existsSync(marker)).toBe(false);
});

// S-29 profile-photos-2: `astro dev` left the killed worker group and held port 4410 after the 2 h timeout.
test("after a model call the controller kills detached processes left in the job worktree, never outside it", async () => {
  const root = directory();
  const worktree = join(process.env.CAISSA_HOME!, "wt", "repo", "job", "task");
  const outside = join(root, "outside");
  mkdirSync(worktree, { recursive: true }); mkdirSync(outside);
  const pids = join(root, "pids");
  const sleeper = (cwd: string) => `spawn(${JSON.stringify(process.execPath)}, ['-e', 'await Bun.sleep(30000)'], { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' })`;
  executable(root, "omp", `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const inside = ${sleeper(worktree)}, away = ${sleeper(outside)}; inside.unref(); away.unref();
writeFileSync(${JSON.stringify(pids)}, JSON.stringify([inside.pid, away.pid])); console.log('{"ok":1}');`);
  process.env.PATH = root;
  const warnings: string[] = [];
  try {
    await invokeAgent({ directory: root, label: "worker-0-a", cwd: worktree, writable: true, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "x", onWarning: (warning) => warnings.push(warning) });
    const [inside, away] = JSON.parse(readFileSync(pids, "utf8")) as number[];
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(inside!); i++) await Bun.sleep(50);
    expect(alive(inside!)).toBe(false);
    expect(alive(away!)).toBe(true);
    expect(warnings).toEqual([expect.stringMatching(new RegExp(`^dobito 1 procesów po worker-0-a .*: ${inside} `))]);
    const end = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.event === "end");
    expect(end.reaped).toHaveLength(1);
  } finally {
    if (existsSync(pids)) for (const pid of JSON.parse(readFileSync(pids, "utf8")) as number[]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
});

// profile-photos (client-app, 2026-10-28): the 429 came in the client's last assistant event; the same stream held "the rate limit" from a plan the worker read.
test("a usage limit in the client's final error is rate-limit with its reset; other exits stay plain", async () => {
  const root = directory();
  const limited = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorStatus: 429, errorMessage: "429 [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-10-28 20:35:44]" } });
  const decoy = JSON.stringify({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "plan.md: every RPC, the rate limit, HTTP 429" }] } });
  const model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  process.env.PATH = root;
  executable(root, "omp", `console.log(${JSON.stringify(decoy + "\n" + limited)}); process.exit(1);`);
  await expect(invokeAgent({ directory: root, label: "limit", cwd: root, model, instructions: "x" })).rejects.toThrow(/^rate-limit: limit omp\/openai-codex\/gpt-6-luna trafił w limit modelu; reset 2026-10-28 20:35:44; see /);
  executable(root, "omp", `console.log(${JSON.stringify(decoy)}); process.exit(1);`);
  await expect(invokeAgent({ directory: root, label: "plain", cwd: root, model, instructions: "x" })).rejects.toThrow("plain client exited 1; see evidence/plain.stdout and .stderr. Automatic retry only after a recognized transport failure (same model) or on the declared fallback.");
  await expect(invokeAgent({ directory: root, label: "plain-fallback", cwd: root, model: { ...model, fallback: { client: "omp", model: "zai/glm-5.3-flash" } }, instructions: "x" })).rejects.toThrow("client exited 1");
  expect(existsSync(join(root, "evidence/plain-fallback-fallback.exit.json"))).toBe(false);
});

// T489 (client-app, 2026-12-04): GLM Flash as the prewalk target answered 429 and the Sonnet worker blocked until the reset.
test("a limit of the prewalk target retries the same main model without prewalk; a main-model limit does not", async () => {
  const root = directory();
  const limit = (provider: string, model: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], provider, model, stopReason: "error", errorStatus: 429, errorMessage: "429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-04 22:21:50 (type=1308)" } });
  const model = { client: "omp" as const, model: "anthropic/claude-sonnet-5-5", prewalkInto: "zai/glm-5.3-flash" };
  process.env.PATH = root;
  executable(root, "omp", `const a=process.argv; if(a.includes("--prewalk")){console.log(${JSON.stringify(limit("zai", "glm-5.3-flash"))});process.exit(1);} console.log("done "+a.includes("--no-prewalk")+" "+a[a.indexOf("--model")+1]);`);
  const warnings: string[] = [];
  expect(await invokeAgent({ directory: root, label: "w", cwd: root, writable: true, model, instructions: "task", onWarning: (warning) => warnings.push(warning) })).toBe("done true anthropic/claude-sonnet-5-5");
  expect(warnings).toEqual(["w omp/zai/glm-5.3-flash (prewalk) trafił w limit modelu; reset 2026-12-04 22:21:50; ponowione na omp/anthropic/claude-sonnet-5-5 bez prewalk, bez zmiany attempt"]);
  expect(readFileSync(join(root, "evidence/w-noprewalk.prompt.md"), "utf8")).toContain("Recovery: the previous model hit its usage limit mid-task.");
  expect(JSON.parse(readFileSync(join(root, "evidence/w-noprewalk.exit.json"), "utf8")).prewalkInto).toBeUndefined();
  // The main model's own limit names the main model and keeps today's path: no retry without prewalk.
  executable(root, "omp", `console.log(${JSON.stringify(limit("anthropic", "claude-sonnet-5-5"))});process.exit(1);`);
  await expect(invokeAgent({ directory: root, label: "m", cwd: root, writable: true, model, instructions: "task" })).rejects.toThrow(/^rate-limit: m omp\/anthropic\/claude-sonnet-5-5 trafił w limit modelu; reset 2026-12-04 22:21:50; see /);
  expect(existsSync(join(root, "evidence/m-noprewalk.exit.json"))).toBe(false);
  // The main model limited after the prewalk retry takes the declared fallback.
  executable(root, "omp", `const a=process.argv; if(a.includes("zai/glm-5.3-flash")&&!a.includes("--prewalk")){console.log("fallback");process.exit(0);} console.log(a.includes("--prewalk")?${JSON.stringify(limit("zai", "glm-5.3-flash"))}:${JSON.stringify(limit("anthropic", "claude-sonnet-5-5"))});process.exit(1);`);
  expect(await invokeAgent({ directory: root, label: "f", cwd: root, writable: true, model: { ...model, fallback: { client: "omp", model: "zai/glm-5.3-flash" } }, instructions: "task" })).toBe("fallback");
  expect(["f.exit.json", "f-noprewalk.exit.json", "f-fallback.exit.json"].map((name) => existsSync(join(root, "evidence", name)))).toEqual([true, true, true]);
});

test("a recognized transport failure retries once on the same model and binds the report to its transport label", async () => {
  const root = directory(), model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  executable(root, "omp", `const fs=require("node:fs"), p=process.env.CAISSA_REPORT_OUTCOME_PATH;
if(!p.endsWith("-transport.outcome.json")) { fs.writeFileSync(p,JSON.stringify({from:"failed call"})); console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[],stopReason:"error",errorMessage:"The socket connection was closed unexpectedly"}})); process.exit(1); }
fs.writeFileSync(p,JSON.stringify({from:"retry"})); console.log("success");`);
  process.env.PATH = root;
  process.env.CAISSA_TRANSPORT_RETRY_MS = "1";
  const warnings: string[] = [];
  const options = { directory: root, label: "worker-0-author", cwd: root, role: "worker", writable: true, model, instructions: "task", onWarning: (warning: string) => warnings.push(warning) };
  expect(await invokeAgent(options)).toBe("success");
  expect(readReportOutcome(root, options.label)).toEqual({ from: "retry" });
  expect(existsSync(join(root, "evidence/worker-0-author.outcome.json"))).toBe(false);
  expect(readFileSync(join(root, "evidence/worker-0-author-transport.prompt.md"), "utf8")).toContain("Recovery: the previous model call failed due to a transport error mid-task");
  expect(JSON.parse(readFileSync(join(root, "evidence/worker-0-author-transport.exit.json"), "utf8"))).toMatchObject({ client: "omp", model: model.model, exit: 0 });
  expect(warnings).toEqual(["worker worker-0-author: The socket connection was closed unexpectedly; ponowienie 1/1 tego samego modelu omp/openai-codex/gpt-6-luna za 0 s, bez zmiany attempt"]);
});

test("an Anthropic stream stall keeps consultation retry labels distinct", async () => {
  const root = directory(), label = "synthesis-retry", model = { client: "claude" as const, model: "haiku" };
  executable(root, "claude", `const fs=require("node:fs"), retry=fs.existsSync(${JSON.stringify(join(root, "evidence/synthesis-retry.exit.json"))});
console.log(JSON.stringify(retry ? {result:"success"} : {api_error:"Anthropic stream stalled while waiting for the next event"}));
if(!retry) process.exit(1);`);
  process.env.PATH = root;
  process.env.CAISSA_TRANSPORT_RETRY_MS = "1";
  const warnings: string[] = [];
  expect(await invokeAgent({ directory: root, label, cwd: root, role: "king", model, schema: { type: "object" }, instructions: "task", onWarning: warning => warnings.push(warning) })).toBe('{"result":"success"}');
  expect(warnings).toEqual(["king synthesis-retry: Anthropic stream stalled while waiting for the next event; ponowienie 1/1 tego samego modelu claude/haiku za 0 s, bez zmiany attempt"]);
  expect(JSON.parse(readFileSync(join(root, "evidence/synthesis-retry-transport.exit.json"), "utf8"))).toMatchObject({ client: "claude", model: model.model, exit: 0 });
});

test("a transport message wrapped in Caissa text mentioning the usage limit still retries", () => {
  const root = directory(), model = { client: "claude" as const, model: "haiku" };
  const wrapper = "see evidence/x and .stderr. Automatic retry only after a recognized transport failure (same model) or on the declared fallback; usage limit";
  const wrapped = new Error(`worker-0-a client exited 1: The socket connection was closed unexpectedly; ${wrapper}`);
  expect(transportFailure(root, "worker-0-a", model, wrapped)).toBe("The socket connection was closed unexpectedly");
  const limited = new Error(`worker-0-b client exited 1: usage limit reached; see evidence/worker-0-b.stdout and .stderr. Automatic retry only after a recognized transport failure (same model) or on the declared fallback.`);
  expect(transportFailure(root, "worker-0-b", model, limited)).toBeUndefined();
});

// planowanie-prostsze (client-app, 2026-11-10): getaddrinfo ENOTFOUND api.x.ai stopped the job; omp had already retried ~55 s (Q6).
const mcpWarning = 'Warning: MCP server "n8n-mcp-skills:n8n-mcp" failed to connect: HTTP 401: {"error":"Missing or invalid Authorization header","message":"Please provide a valid Bearer token"}';
function flakyOmp(root: string, failures: number, onFail = "") {
  const count = join(root, "count");
  executable(root, "omp", `const fs=require("node:fs"), n=fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)},"utf8")) : 0;
fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
if(n < ${failures}) { ${onFail} console.error(${JSON.stringify(mcpWarning)}); console.log(JSON.stringify({type:"auto_retry_end",success:false,finalError:"getaddrinfo ENOTFOUND api.x.ai"})); process.exit(1); }
console.log("success");`);
  return () => Number(readFileSync(count, "utf8"));
}

test("a transient error retries up to five times with growing pauses, then fails naming the exhausted retries", async () => {
  const model = { client: "omp" as const, model: "xai-oauth/grok-4.7" };
  process.env.CAISSA_TRANSPORT_RETRY_MS = "20,40,60,80,100";
  const root = directory(), calls = flakyOmp(root, 5), warnings: string[] = [];
  process.env.PATH = root;
  expect(await invokeAgent({ directory: root, label: "worker-0-a", cwd: root, role: "worker", writable: true, model, instructions: "task", onWarning: (w) => warnings.push(w) })).toBe("success");
  expect(calls()).toBe(6);
  expect(warnings).toHaveLength(5);
  warnings.forEach((w, k) => expect(w).toBe(`worker worker-0-a: getaddrinfo ENOTFOUND api.x.ai; ponowienie ${k + 1}/5 tego samego modelu omp/xai-oauth/grok-4.7 za 0 s, bez zmiany attempt`));
  expect(readFileSync(join(root, "evidence/worker-0-a-transport.prompt.md"), "utf8").split("Recovery: the previous model call failed due to a transport error").length).toBe(2);
  const starts = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === "start").map((e) => Date.parse(e.at));
  const ends = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === "end").map((e) => Date.parse(e.at));
  [20, 40, 60, 80, 100].forEach((ms, k) => expect(starts[k + 1]! - ends[k]!).toBeGreaterThanOrEqual(ms - 1));

  const root2 = directory(), calls2 = flakyOmp(root2, 6);
  process.env.PATH = root2;
  await expect(invokeAgent({ directory: root2, label: "worker-0-b", cwd: root2, model, instructions: "task" })).rejects.toThrow(/^worker-0-b-transport client exited 1; see .*; 5 ponowień transportu wyczerpanych$/);
  expect(calls2()).toBe(6);
});

test("transport recognition reads the client's final error, not stderr noise", () => {
  const omp = { client: "omp" as const, model: "x" }, claude = { client: "claude" as const, model: "haiku" };
  const judge = (final: string, stderr = "", model: { client: "omp" | "claude"; model: string } = omp) => {
    const root = directory();
    if (final && model.client === "omp") writeFileSync(join(root, "evidence/l.stdout"), JSON.stringify({ type: "auto_retry_end", success: false, finalError: final }) + "\n");
    writeFileSync(join(root, "evidence/l.stderr"), stderr);
    return transportFailure(root, "l", model, new Error(model.client === "claude" && final ? `l client exited 1: ${final}; see evidence/l.stdout and .stderr.` : "l client exited 1; see evidence/l.stdout and .stderr."));
  };
  for (const final of ["getaddrinfo ENOTFOUND api.x.ai", "The socket connection was closed unexpectedly", "Anthropic stream stalled", "read ECONNRESET", "fetch failed", '529 {"type":"overloaded_error"}', "503 Service Unavailable"]) expect(judge(final, mcpWarning)).toBeDefined();
  expect(judge("API Error: 500 Internal server error", "", claude)).toBe("500 Internal server error");
  for (const final of ["API Error: 400 tools.1.custom.input_schema.type: Field required", "No API key for provider: anthropic", "429 Usage limit reached for 5 hour", "rate limit exceeded; 503", "401 invalid x-api-key"]) expect(judge(final)).toBeUndefined();
  expect(judge("getaddrinfo ENOTFOUND api.x.ai", "No API key for provider: anthropic")).toBeUndefined();
  for (const stderr of ['Warning: MCP server "x" failed to connect: fetch failed', "error: boom\n    at run (x.ts:503:12)", "      at async <anonymous> (/home/user/.caissa/wt/c9db659c9a0c/jev-kalibracja-3/checkouts/co-xr2v6f/skills/caissa-king/scripts/git-delivery.test.ts:504:33)", "Ran 3 tests across 1 file. [503.22ms]"]) expect(judge("", stderr)).toBeUndefined();
  expect(judge("", `${mcpWarning}\nerror: getaddrinfo ENOTFOUND api.x.ai`)).toBeDefined();
});

test("an aborted signal ends the pause before the next retry", async () => {
  const model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  process.env.CAISSA_TRANSPORT_RETRY_MS = "5000";
  for (const early of [false, true]) {
    const root = directory(), calls = flakyOmp(root, 6), controller = new AbortController();
    process.env.PATH = root;
    const started = performance.now();
    const pending = invokeAgent({ directory: root, label: "a", cwd: root, model, instructions: "task", signal: controller.signal, onWarning: () => { if (early) controller.abort("sibling"); } });
    if (!early) setTimeout(() => controller.abort("sibling"), 300);
    await expect(pending).rejects.toThrow("timeout or cancellation: sibling (w przerwie przed ponowieniem 1/1)");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(calls()).toBe(1);
  }
});

test("the retry schedule ignores empty or invalid overrides", () => {
  const fallback = [60_000, 120_000, 240_000, 480_000, 960_000];
  for (const value of ["", "abc", "10,-1", "Infinity"]) { process.env.CAISSA_TRANSPORT_RETRY_MS = value; expect(transportRetryMs()).toEqual(fallback); }
  delete process.env.CAISSA_TRANSPORT_RETRY_MS;
  expect(transportRetryMs()).toEqual(fallback);
  process.env.CAISSA_TRANSPORT_RETRY_MS = "1,2";
  expect(transportRetryMs()).toEqual([1, 2]);
});

// T486 (client-app, 2026-12-02..04): three worker timeouts each waited for the king's resume of the same assignment.
test("a worker or docs timeout continues once on the same model under its -timeout label; a second timeout or another role blocks", async () => {
  const root = directory(), model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  executable(root, "omp", `const fs=require("node:fs"), p=process.env.CAISSA_REPORT_OUTCOME_PATH ?? "";
if(!p.endsWith("-timeout.outcome.json") || process.env.HANG_ALWAYS) { if(p) fs.writeFileSync(p,JSON.stringify({from:"timed out call"})); await Bun.sleep(10000); }
fs.writeFileSync(p,JSON.stringify({from:"continuation"})); console.log("success");`);
  process.env.PATH = root;
  for (const role of ["worker", "docs"]) {
    const warnings: string[] = [], label = `${role}-0-author`;
    const options = { directory: root, label, cwd: root, role, writable: true, model, instructions: "task", timeoutMs: 1500, onWarning: (warning: string) => warnings.push(warning) };
    expect(await invokeAgent(options)).toBe("success");
    expect(readReportOutcome(root, label)).toEqual({ from: "continuation" });
    expect(existsSync(join(root, `evidence/${label}.outcome.json`))).toBe(false);
    expect(readFileSync(join(root, `evidence/${label}-timeout.prompt.md`), "utf8")).toContain("Recovery: the previous call of this assignment hit its time limit");
    expect(warnings).toEqual([`${role} ${label}: limit czasu 0 min; jedno wznowienie tego samego modelu omp/openai-codex/gpt-6-luna z zachowanym WIP, bez zmiany attempt`]);
    // The continuation timing out too blocks as before: one continuation per call.
    await expect(invokeAgent({ ...options, env: { ...process.env, HANG_ALWAYS: "1" } })).rejects.toThrow("timeout after 1500ms");
    expect(JSON.parse(readFileSync(join(root, `evidence/${label}-timeout.exit.json`), "utf8")).problem).toStartWith("timeout after 1500ms");
  }
  for (const extra of [{ role: "maps", writable: true, label: "maps" }, { role: "arbiter", label: "arbiter-0" }, { role: "worker", label: "worker-0-author-report" }]) {
    await expect(invokeAgent({ directory: root, cwd: root, model, instructions: "task", timeoutMs: 300, ...extra })).rejects.toThrow("timeout after 300ms");
    expect(existsSync(join(root, `evidence/${extra.label}-timeout.exit.json`))).toBe(false);
  }
}, 30000);

test("unrecognized, timeout, and missing-key exits do not trigger a transport retry", async () => {
  for (const [label, stderr] of [
    ["other", "unexpected application failure"],
    ["timeout", "timeout after 5000ms"],
    ["missing-key", "No API key for provider: anthropic"],
  ]) {
    const root = directory();
    executable(root, "omp", `console.error(${JSON.stringify(stderr)}); process.exit(1);`);
    process.env.PATH = root;
    await expect(invokeAgent({ directory: root, label, cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "task" })).rejects.toThrow("client exited 1");
    expect(existsSync(join(root, `evidence/${label}-transport.exit.json`))).toBe(false);
  }
});

// Grok's review of T167: a Mac without /usr/sbin/lsof made Bun.spawnSync throw ENOENT from the call's finally and hid the model's result.
test.skipIf(existsSync("/proc/self/cwd"))("a missing lsof leaves the model result and a warning, not an exception", async () => {
  const root = directory();
  const worktree = join(process.env.CAISSA_HOME!, "wt", "repo", "job", "lsof");
  mkdirSync(worktree, { recursive: true });
  executable(root, "omp", `console.log('{"ok":1}');`);
  process.env.PATH = root;
  const original = Bun.spawnSync;
  const spawned = spyOn(Bun, "spawnSync").mockImplementation(((argv: string[], ...rest: unknown[]) => {
    if (argv[0] === "/usr/sbin/lsof") throw Object.assign(new Error("ENOENT: no such file or directory, posix_spawn '/usr/sbin/lsof'"), { code: "ENOENT" });
    return (original as (...args: unknown[]) => unknown)(argv, ...rest);
  }) as typeof Bun.spawnSync);
  const warnings: string[] = [];
  try {
    expect(await invokeAgent({ directory: root, label: "worker-0-lsof", cwd: worktree, writable: true, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "x", onWarning: (warning) => warnings.push(warning) })).toBe('{"ok":1}');
  } finally { spawned.mockRestore(); }
  expect(warnings).toEqual([expect.stringMatching(/^nie sprawdzono procesów-sierot po worker-0-lsof .*ENOENT/)]);
});

test("usage comes only from the native envelope, never from worker JSON", async () => {
  const root = directory();
  const claudeEnvelope = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", duration_ms: 4, total_cost_usd: 0.25, usage: { input_tokens: 11, output_tokens: 7 }, result: "{\"ok\":true}" });
  const worker = JSON.stringify({ status: "ready", report: "done", reason: null, usage: { input_tokens: 999, input: 999, output_tokens: 999 }, total_cost_usd: 9, type: "result" });
  const ompEvents = [
    JSON.stringify({ type: "session", version: 3, id: "s" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 3, output: 4, cost: { total: 0.5 } }, content: [{ type: "text", text: "{\"ok\":1}" }] } }),
    JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", usage: { input: 99, output: 99, cost: { total: 9 } }, content: [{ type: "text", text: "ignore" }] }] }),
  ].join("\n") + "\n";
  executable(root, "claude", `console.log(${JSON.stringify(claudeEnvelope)});`);
  executable(root, "omp", `console.log(${JSON.stringify(ompEvents)});`);
  process.env.PATH = root;
  const claudeSeen: Usage[] = [];
  const claude = await invokeAgent({ directory: root, label: "claude", cwd: root, model: { client: "claude", model: "haiku" }, instructions: "x", onUsage: (usage) => claudeSeen.push(usage) });
  expect(claudeSeen).toEqual([{ inputTokens: 11, outputTokens: 7, costUsd: 0.25 }]);
  expect(claude).toContain('"session_id":"s"');
  executable(root, "claude", `console.log(${JSON.stringify(worker)});`);
  const decoy: Usage[] = [];
  await invokeAgent({ directory: root, label: "decoy", cwd: root, model: { client: "claude", model: "haiku" }, instructions: "x", onUsage: (usage) => decoy.push(usage) });
  expect(decoy).toEqual([{ inputTokens: null, outputTokens: null, costUsd: null }]);
  const ompSeen: Usage[] = [];
  const report = await invokeAgent({ directory: root, label: "omp", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "x", onUsage: (usage) => ompSeen.push(usage) });
  expect(ompSeen).toEqual([{ inputTokens: 3, outputTokens: 4, costUsd: 0.5 }]);
  expect(report).toBe('{"ok":1}');
  executable(root, "omp", `console.log(${JSON.stringify(worker)});`);
  const ompDecoy: Usage[] = [];
  const raw = await invokeAgent({ directory: root, label: "omp-decoy", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: "x", onUsage: (usage) => ompDecoy.push(usage) });
  expect(ompDecoy).toEqual([{ inputTokens: null, outputTokens: null, costUsd: null }]);
  expect(raw).toBe(worker);
});

test("stage evidence records argv and duration for success, failure and timeout", async () => {
  const root = directory();
  const body = "plan body";
  const ompEvents = [
    JSON.stringify({ type: "session", version: 3, id: "s" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 3, output: 4, cost: { total: 0.5 } }, content: [{ type: "text", text: "{\"ok\":1}" }] } }),
  ].join("\n") + "\n";
  const claudeEnvelope = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", duration_ms: 4, usage: { input_tokens: 1, output_tokens: 1 }, result: "{\"ok\":true}" });
  executable(root, "omp", `console.log(${JSON.stringify(ompEvents)});`);
  executable(root, "claude", `console.log(${JSON.stringify(claudeEnvelope)});`);
  process.env.PATH = root;
  await invokeAgent({ directory: root, label: "omp-ok", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna", thinking: "high" }, instructions: body });
  const ompExit = JSON.parse(readFileSync(join(root, "evidence/omp-ok.exit.json"), "utf8"));
  expect(ompExit.durationMs).toBeGreaterThanOrEqual(0);
  expect(ompExit.argv).toContain("--model");
  expect(ompExit.argv).toContain("openai-codex/gpt-6-luna");
  expect(ompExit.argv).toContain("--no-prewalk");
  expect(ompExit.argv[ompExit.argv.indexOf("--thinking") + 1]).toBe("high");
  await invokeAgent({ directory: root, label: "claude-ok", cwd: root, model: { client: "claude", model: "haiku" }, instructions: body });
  const claudeExit = JSON.parse(readFileSync(join(root, "evidence/claude-ok.exit.json"), "utf8"));
  expect(claudeExit.durationMs).toBeGreaterThanOrEqual(0);
  expect(claudeExit.argv).toContain("haiku");
  await invokeAgent({ directory: root, label: "prewalk", cwd: root, writable: true, model: { client: "omp", model: "openai-codex/gpt-6-luna", prewalkInto: "zai/glm-5.3-flash" }, instructions: body });
  const prewalk = JSON.parse(readFileSync(join(root, "evidence/prewalk.exit.json"), "utf8"));
  expect(prewalk.prewalkInto).toBe("zai/glm-5.3-flash");
  expect(prewalk.argv).toContain("--prewalk");
  expect(prewalk.argv).toContain("--prewalk-into");
  expect(prewalk.argv).toContain("zai/glm-5.3-flash");
  expect(prewalk.argv.join(",")).toContain("todo");
  expect(prewalk.durationMs).toBeGreaterThanOrEqual(0);
  const bare = directory();
  process.env.PATH = bare;
  await expect(invokeAgent({ directory: bare, label: "missing-omp", cwd: bare, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions: body })).rejects.toThrow("Missing native client");
  const missingOmp = JSON.parse(readFileSync(join(bare, "evidence/missing-omp.exit.json"), "utf8"));
  expect(missingOmp.pid).toBeUndefined();
  expect(missingOmp.durationMs).toBeGreaterThanOrEqual(0);
  expect(missingOmp.argv).toContain("--model");
  await expect(invokeAgent({ directory: bare, label: "missing-claude", cwd: bare, model: { client: "claude", model: "haiku" }, instructions: body })).rejects.toThrow("Missing native client");
  const missingClaude = JSON.parse(readFileSync(join(bare, "evidence/missing-claude.exit.json"), "utf8"));
  expect(missingClaude.durationMs).toBeGreaterThanOrEqual(0);
  executable(root, "claude", `await Bun.sleep(5000);`);
  process.env.PATH = root;
  await expect(invokeAgent({ directory: root, label: "claude-hang", cwd: root, model: { client: "claude", model: "haiku", timeoutMs: 300 }, instructions: body })).rejects.toThrow("timeout");
  const claudeHang = JSON.parse(readFileSync(join(root, "evidence/claude-hang.exit.json"), "utf8"));
  expect(claudeHang.durationMs).toBeGreaterThanOrEqual(250);
  expect(claudeHang.argv).toContain("haiku");
});

test("queen argv disables every tool source without a read fallback or implicit model substitution", () => {
  const omp = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
  const claude = { client: "claude" as const, model: "haiku" };
  const ompNone = agentArgs(omp, "prompt.md", "task", false, { type: "object" }, "none");
  expect(ompNone).toContain("--no-tools");
  expect(ompNone).not.toContain("--tools");
  expect(ompNone).toContain("--no-extensions");
  const noToolsConfig = ompNone[ompNone.lastIndexOf("--config") + 1];
  expect(noToolsConfig).toBe(join(import.meta.dir, "omp-read-only.yml"));
  expect(ompNone).toContain("--no-prewalk");
  expect(ompNone).toContain("openai-codex/gpt-6-luna");
  expect(ompNone[ompNone.indexOf("--thinking") + 1]).toBe("medium");
  expect(ompNone[ompNone.indexOf("--config") + 1]).toBe(join(import.meta.dir, "omp-no-model-fallback.yml"));
  expect(ompNone).toContain("--mode");
  const claudeNone = agentArgs(claude, "prompt.md", "task", false, { type: "object" }, "none");
  expect(claudeNone[claudeNone.indexOf("--tools") + 1]).toBe("");
  expect(claudeNone.join(",")).not.toContain("Read");
  expect(claudeNone).toContain("--strict-mcp-config");
  expect(claudeNone).not.toContain("--config");
  expect(claudeNone).toContain("haiku");
  const ompReadOnly = agentArgs(omp, "prompt.md", "task");
  expect(ompReadOnly[ompReadOnly.indexOf("--tools") + 1]).toBe("read,glob,grep");
  expect(ompReadOnly[ompReadOnly.indexOf("--config") + 1]).toBe(join(import.meta.dir, "omp-no-model-fallback.yml"));
  expect(ompReadOnly).not.toContain("write");
  expect(ompReadOnly).toContain("--no-extensions");
  expect(ompReadOnly[ompReadOnly.lastIndexOf("--config") + 1]).toBe(join(import.meta.dir, "omp-read-only.yml"));
  expect(ompReadOnly).not.toContain("--no-tools");
  const ompWrite = agentArgs(omp, "prompt.md", "task", true);
  expect(ompWrite[ompWrite.indexOf("--tools") + 1]).toBe("read,glob,grep,write,edit,bash");
  expect(ompWrite[ompWrite.indexOf("--config") + 1]).toBe(join(import.meta.dir, "omp-no-model-fallback.yml"));
  expect(ompWrite).not.toContain("--no-extensions");
  expect(ompNone.some((arg) => arg.startsWith("@"))).toBe(false);
  expect(ompNone).not.toContain("--");
  expect(ompReadOnly.at(-1)).toBe("@prompt.md");
  expect(ompWrite.at(-1)).toBe("@prompt.md");
  expect(() => agentArgs(omp, "prompt.md", "task", false, undefined, "read" as "none")).toThrow(/read fallback/);
  expect(() => agentArgs({ ...omp, prewalkInto: "zai/glm-5.3-flash" }, "prompt.md", "task", true, undefined, "none")).toThrow("Constrained tools");
});

// OMP's file-mention auto-read truncates a @path prompt at 50 KiB (51200 bytes) and drops the schema tail.
const ompTruncationBytes = 50 * 1024;
test("queen prompts over the OMP @file truncation threshold arrive whole on stdin with the schema tail intact", async () => {
  const root = directory();
  const capture = join(root, "captured.json");
  executable(root, "omp", `const stdin = await Bun.stdin.text();
await Bun.write(process.env.STUB_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), stdin }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "{\\"ok\\":1}" }] } }));`);
  process.env.PATH = root;
  const schemaTail = "\nReturn ONLY JSON matching this schema:\n{\"type\":\"object\",\"properties\":{\"schemaTail\":{\"type\":\"boolean\"}},\"required\":[\"schemaTail\"]}";
  const instructions = "x".repeat(ompTruncationBytes) + schemaTail;
  expect(Buffer.byteLength(instructions)).toBeGreaterThan(ompTruncationBytes);
  const queen = await invokeAgent({ directory: root, label: "queen-0", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions, env: { ...process.env, STUB_CAPTURE: capture } });
  expect(queen).toBe('{"ok":1}');
  const seen = JSON.parse(readFileSync(capture, "utf8")) as { argv: string[]; stdin: string };
  expect(seen.stdin).toBe(instructions);
  expect(seen.stdin.endsWith(schemaTail)).toBe(true);
  expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("read,glob,grep");
  expect(seen.argv.some((arg) => arg.startsWith("@"))).toBe(false);
  expect(readFileSync(join(root, "evidence/queen-0.prompt.md"), "utf8")).toBe(instructions);
  const exit = JSON.parse(readFileSync(join(root, "evidence/queen-0.exit.json"), "utf8"));
  expect(exit.argv.some((arg: string) => arg.startsWith("@"))).toBe(false);
  for (const [label, tools] of [["planner-0", "none"], ["feasibility", "none"], ["arbiter", "default"]] as const) {
    const planner = await invokeAgent({ directory: root, label, cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna" }, instructions, tools, env: { ...process.env, STUB_CAPTURE: capture } });
    expect(planner).toBe('{"ok":1}');
    const explicit = JSON.parse(readFileSync(capture, "utf8")) as { argv: string[]; stdin: string };
    expect(explicit.stdin).toBe(instructions);
    expect(explicit.argv.some((arg) => arg.startsWith("@"))).toBe(false);
    if (tools === "none") expect(explicit.argv).toContain("--no-tools");
    else expect(explicit.argv[explicit.argv.indexOf("--tools") + 1]).toBe("read,glob,grep");
  }
});

test("a deadline still kills a no-tools stage that never drains its stdin pipe", async () => {
  const root = directory();
  // Block the child on an undrained stdin pipe (no timer): only the real deadline under test can end it.
  executable(root, "omp", `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`);
  process.env.PATH = root;
  const instructions = "y".repeat(ompTruncationBytes + 1024);
  await expect(invokeAgent({ directory: root, label: "queen-deadline", tools: "none", cwd: root, model: { client: "omp", model: "openai-codex/gpt-6-luna", timeoutMs: 150 }, instructions })).rejects.toThrow("timeout");
  const exit = JSON.parse(readFileSync(join(root, "evidence/queen-deadline.exit.json"), "utf8"));
  expect(() => process.kill(exit.pid, 0)).toThrow();
});


test("agentJSON accepts the last object, prose, fences and native envelopes", () => {
  const omp = { client: "omp" as const, model: "m" };
  const claude = { client: "claude" as const, model: "haiku" };
  expect(agentJSON("notes {\"a\":1} tail {\"b\":2}", omp)).toEqual({ b: 2 });
  expect(agentJSON("Gotowe.\n```json\n{\"status\":\"ready\"}\n```\n", omp)).toEqual({ status: "ready" });
  const envelope = JSON.stringify({ type: "result", subtype: "success", session_id: "s", is_error: false, structured_output: { ok: true }, result: "ignore {\"no\":1}" });
  expect(agentJSON(`preamble ${envelope}`, claude)).toEqual({ ok: true });
  expect(agentJSON(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "Gotowe. {\"ok\":true}" }), claude)).toEqual({ ok: true });
  expect(() => agentJSON("no object", omp)).toThrow(/JSON object/);
});

test("rename failure closes the pane it just created", () => {
  const saved = { HERDR_ENV: process.env.HERDR_ENV, HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH };
  const root = directory();
  const live = join(root, "live-panes.json");
  writeFileSync(live, JSON.stringify(["king"]));
  executable(root, "herdr", `import { readFileSync, writeFileSync } from "node:fs";
const live = ${JSON.stringify(live)};
const panes = JSON.parse(readFileSync(live, "utf8"));
const args = process.argv.slice(2);
const [group, action] = args;
const caller = { pane_id: "king", terminal_id: "king-terminal", tab_id: "king-tab", workspace_id: "workspace" };
if (group === "pane" && action === "current") { console.log(JSON.stringify({ result: { pane: caller } })); process.exit(0); }
if (group === "pane" && action === "list") { console.log(JSON.stringify({ result: { panes: [caller] } })); process.exit(0); }
if (group === "pane" && action === "split") {
  writeFileSync(live, JSON.stringify([...panes, "new-pane"]));
  console.log(JSON.stringify({ result: { pane: { pane_id: "new-pane", terminal_id: "new-terminal", tab_id: "king-tab", workspace_id: "workspace" } } }));
  process.exit(0);
}
if (group === "pane" && action === "rename") { console.error("rename refused"); process.exit(1); }
if (group === "pane" && action === "close") { writeFileSync(live, JSON.stringify(panes.filter(id => id !== args[2]))); console.log(JSON.stringify({ result: {} })); process.exit(0); }
console.error("unexpected " + args.join(" "));
process.exit(1);`);
  process.env.PATH = root;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = join(root, "socket");
  try {
    expect(() => createPane("/player/project", "job-1")).toThrow("herdr pane rename: rename refused");
    expect(JSON.parse(readFileSync(live, "utf8"))).toEqual(["king"]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
