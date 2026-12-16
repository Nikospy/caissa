import "./test-home.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerMain, recordLedger } from "./ledger.ts";
import type { LedgerEntry } from "./ledger.ts";
import { callLogPath, invokeAgent } from "./runtime.ts";
import { caissaHome } from "./shared.ts";
import { jobStateRoot } from "./workspace.ts";

const roots: string[] = [];
const savedHome = process.env.CAISSA_HOME;
const savedPath = process.env.PATH;
const model = { client: "omp" as const, model: "openai-codex/gpt-6-luna" };
const usage = [
  JSON.stringify({ type: "session", version: 3, id: "s" }),
  JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 3, output: 4, cost: { total: 0.5 } }, content: [{ type: "text", text: "{\"ok\":1}" }] } }),
].join("\n") + "\n";

afterEach(() => {
  process.env.CAISSA_HOME = savedHome;
  process.env.PATH = savedPath;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-ledger-"));
  roots.push(root);
  process.env.CAISSA_HOME = join(root, ".caissa");
  mkdirSync(process.env.CAISSA_HOME, { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  process.env.PATH = bin;
  const path = join(root, "project");
  mkdirSync(path);
  writeFileSync(join(path, "README.md"), "base\n");
  git(path, ["init", "-b", "main"]);
  git(path, ["add", "."]);
  git(path, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base"]);
  return path;
}
function job(path: string, id: string): string {
  const directory = join(jobStateRoot(path), id);
  mkdirSync(directory, { recursive: true });
  return directory;
}
function save(directory: string, path: string, id: string, phase: string, extra: Record<string, unknown> = {}) {
  writeFileSync(join(directory, "run.json"), JSON.stringify({
    version: 1, id, project: path, phase, token: "token-1", attempt: 0, approval: "Zgoda z czatu",
    updatedAt: "2026-10-16T12:00:00.000Z",
    metrics: { rounds: phase === "triage" ? 3 : 1, stages: { queenMs: 2000, workerMs: 0, setupColdMs: 0, setupWarmMs: 0, checksMs: 0, arbiterMs: 0, catchupMs: 0, landMs: 0 } },
    models: { arbiter: { client: "omp", model: "xai-oauth/grok-4.7" } },
    ...extra,
  }));
}
function lines(path: string): LedgerEntry[] {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as LedgerEntry);
}
function repoLedger(directory: string): string {
  return join(directory, "..", "ksiega.jsonl");
}
function executable(bin: string, body: string) {
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "omp");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
  process.env.PATH = bin;
}
async function ran(directory: string, label: string, body: string, writable = false) {
  mkdirSync(join(directory, "evidence"), { recursive: true });
  await invokeAgent({ directory, label, cwd: directory, model, instructions: "x", writable });
}

test("complete and blocked write one row with real models, tokens and known player inputs", async () => {
  const path = project();
  const bin = join(path, "..", "bin");
  executable(bin, `console.log(${JSON.stringify(usage)});`);
  const done = job(path, "done");
  await ran(done, "queen-0", usage);
  writeFileSync(join(done, "evidence/addons.json"), JSON.stringify({ records: [{ kind: "skills", name: "legacy", source: "git+https://example.invalid/legacy", version: "abc123", cached: true }] }));
  save(done, path, "done", "complete");
  recordLedger(done);
  const entry = lines(repoLedger(done))[0]!;
  expect(entry.result).toBe("complete");
  expect(entry.addons).toEqual([{ kind: "skills", name: "legacy", source: "git+https://example.invalid/legacy", version: "abc123", cached: true }]);
  expect(entry.repo).toBe(path);
  expect(entry.models).toEqual(["queen:omp/openai-codex/gpt-6-luna"]);
  expect(entry.models.join(" ")).not.toContain("grok");
  expect(entry.tokens).toEqual({ input: 3, output: 4, costUsd: 0.5 });
  expect(entry.calls).toBe(1);
  expect(entry.rounds).toBe(1);
  expect(entry.stages.queen).toBe(2);
  expect(entry.stages.worker).toBeUndefined();
  expect(entry.player).toEqual({ go: 1 });
  expect({ tools: entry.tools, skills: entry.skills, mcp: entry.mcp }).toEqual({ tools: [], skills: [], mcp: [] });
  expect(JSON.stringify(entry)).not.toContain("przyjmuj");
  expect(lines(join(caissaHome(), "ksiega.jsonl"))).toEqual([entry]);

  const blocked = job(path, "stuck");
  save(blocked, path, "stuck", "blocked", { token: "blocked-token" });
  recordLedger(blocked);
  const failure = lines(repoLedger(blocked)).at(-1)!;
  expect(failure.result).toBe("blocked");
  expect(failure.calls).toBe(0);
  expect(failure.tokens).toEqual({ input: null, output: null, costUsd: null });
  expect(failure.player).toEqual({ go: 1 });

  const refused = job(path, "refused");
  save(refused, path, "refused", "blocked", { token: "refuse-token", requiresDecision: true });
  recordLedger(refused);
  expect(lines(repoLedger(refused)).at(-1)!.result).toBe("odmowa");
});

test("a row carries reason and problem from run.json, null without them, and ksiega counts reasons", () => {
  const path = project();
  const conflicted = job(path, "conflicted");
  save(conflicted, path, "conflicted", "blocked", { reason: "merge-conflict", problem: "merge-conflict: source.md" });
  recordLedger(conflicted);
  expect(lines(repoLedger(conflicted))[0]!).toMatchObject({ reason: "merge-conflict", problem: "merge-conflict: source.md" });
  const plain = job(path, "plain");
  save(plain, path, "plain", "complete", { token: "plain-token" });
  recordLedger(plain);
  expect(lines(repoLedger(plain)).at(-1)!).toMatchObject({ reason: null, problem: null });
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line) => { printed.push(String(line)); });
  try { ledgerMain(["ksiega", "--repo", path]); } finally { spy.mockRestore(); }
  expect(printed.at(-1)).toBe("powody: merge-conflict 1");
});
test("ksiega counts the latest reason once per repo and job from cumulative rows", () => {
  const path = project();
  const rows: LedgerEntry[] = [];
  const base: LedgerEntry = {
    key: "", date: "2026-11-09", repo: path, id: "", result: "blocked", models: [], tools: [], skills: [], mcp: [],
    addons: [], stages: {}, rounds: null, calls: 0, player: {}, tokens: { input: null, output: null, costUsd: null },
    reason: null, problem: null,
  };
  for (let i = 0; i < 8; i++) {
    const id = `environment-${i}`;
    rows.push({ ...base, key: `${id}-1`, id, reason: i < 2 ? "environment" : null });
    if (i < 3) rows.push({ ...base, key: `${id}-2`, id, result: "complete", reason: i < 2 ? "environment" : null });
  }
  for (let i = 0; i < 5; i++) {
    const id = `failure-${i}`;
    const count = i < 2 ? 3 : 2;
    for (let n = 1; n <= count; n++) {
      rows.push({ ...base, key: `${id}-${n}`, id, reason: "failure" });
    }
  }
  writeFileSync(join(caissaHome(), "ksiega.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation(line => { printed.push(String(line)); });
  try { ledgerMain(["ksiega"]); } finally { spy.mockRestore(); }
  expect(printed.at(-1)).toBe("powody: environment 2, failure 5");
});

test("known token sums survive a call that reported no usage", async () => {
  const path = project();
  const directory = job(path, "partial-usage");
  const bin = join(path, "..", "bin");
  executable(bin, `console.log(${JSON.stringify(usage)});`);
  await ran(directory, "queen-0", usage);
  executable(bin, `console.log(${JSON.stringify('{"status":"ready","usage":{"input_tokens":999}}')});`);
  await ran(directory, "worker-0-task", "decoy", true);
  mkdirSync(join(directory, "approved"), { recursive: true });
  writeFileSync(join(directory, "approved/brief.json"), JSON.stringify({ tools: ["browser"], skills: ["local-skill"], mcp: ["chosen"] }));
  save(directory, path, "partial-usage", "triage", { token: "triage-token" });
  recordLedger(directory);
  const entry = lines(repoLedger(directory)).at(-1)!;
  expect(entry.result).toBe("triage");
  expect(entry.calls).toBe(2);
  expect(entry.rounds).toBe(3);
  expect(entry.tokens).toEqual({ input: 3, output: 4, costUsd: 0.5 });
  expect(entry.models).toEqual(["queen:omp/openai-codex/gpt-6-luna", "worker:omp/openai-codex/gpt-6-luna"]);
  expect(entry).toMatchObject({ tools: ["browser"], skills: ["local-skill"], mcp: ["chosen"] });
});

test("an interrupted invocation is counted even when its controller could not write an end", () => {
  const path = project();
  const directory = job(path, "interrupted");
  writeFileSync(join(directory, "calls.jsonl"), JSON.stringify({ event: "start", id: "started", label: "worker-0-task", client: "omp", model: "openai-codex/gpt-6-luna" }) + "\n");
  save(directory, path, "interrupted", "blocked");
  recordLedger(directory);
  const entry = lines(repoLedger(directory))[0]!;
  expect(entry.calls).toBe(1);
  expect(entry.models).toEqual(["worker:omp/openai-codex/gpt-6-luna"]);
  expect(entry.tokens).toEqual({ input: null, output: null, costUsd: null });
});

test("the same completion is not duplicated when updatedAt changes; a new token is a new row", () => {
  const path = project();
  const directory = job(path, "again");
  save(directory, path, "again", "complete");
  recordLedger(directory);
  const run = JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
  run.updatedAt = "2026-10-16T18:00:00.000Z";
  writeFileSync(join(directory, "run.json"), JSON.stringify(run));
  recordLedger(directory);
  expect(lines(repoLedger(directory))).toHaveLength(1);
  expect(lines(join(caissaHome(), "ksiega.jsonl"))).toHaveLength(1);
  expect(lines(repoLedger(directory))[0]!.date).toBe("2026-10-16T12:00:00.000Z");
  run.token = "token-2";
  run.phase = "blocked";
  writeFileSync(join(directory, "run.json"), JSON.stringify(run));
  recordLedger(directory);
  expect(lines(repoLedger(directory)).map((row) => row.result)).toEqual(["complete", "blocked"]);
});

test("a failed sink warns and a later call repairs it without a second row", () => {
  const path = project();
  const directory = job(path, "repair");
  save(directory, path, "repair", "blocked", { token: "repair-token" });
  const home = process.env.CAISSA_HOME!;
  const blocker = join(path, "..", "not-a-directory");
  writeFileSync(blocker, "x");
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line) => { errors.push(String(line)); });
  process.env.CAISSA_HOME = blocker;
  expect(() => recordLedger(directory)).not.toThrow();
  expect(lines(repoLedger(directory))).toHaveLength(1);
  expect(errors.join("\n")).toContain("Księga");
  process.env.CAISSA_HOME = home;
  recordLedger(directory);
  spy.mockRestore();
  const repo = lines(repoLedger(directory));
  const global = lines(join(caissaHome(), "ksiega.jsonl"));
  expect(repo).toHaveLength(1);
  expect(global).toEqual(repo);
});

test("clarify rounds stay in the job call log and consultation records only known player inputs", async () => {
  const path = project();
  executable(join(path, "..", "bin"), `console.log(${JSON.stringify(usage)});`);
  const directory = job(path, "consult");
  for (const [round, label] of [[1, "recon"], [2, "sage"]] as const) {
    await ran(join(directory, "deliberation", String(round)), label, usage);
  }
  expect(callLogPath(join(directory, "deliberation/2"))).toBe(join(directory, "calls.jsonl"));
  const log = readFileSync(join(directory, "calls.jsonl"), "utf8");
  expect(log).toContain('"round":1');
  expect(log).toContain('"round":2');
  mkdirSync(join(directory, "deliberation/2/packet"), { recursive: true });
  writeFileSync(join(directory, "deliberation/2/packet/request.json"), JSON.stringify({ answers: ["pierwsza", "druga"] }));
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify({
    version: 1, id: "consult", project: path, revision: 2, phase: "awaiting-go", token: "consult-token", updatedAt: "2026-10-16T12:00:00.000Z",
  }));
  recordLedger(directory);
  const entry = lines(repoLedger(directory))[0]!;
  expect(entry.result).toBe("awaiting-go");
  expect(entry.calls).toBe(2);
  expect(entry.rounds).toBe(2);
  expect(entry.player).toEqual({ consider: 1, answers: 2 });
  expect(entry.player.go).toBeUndefined();
  expect(JSON.stringify(entry)).not.toContain("przyjmuj");
  expect(entry.models).toContain("king:omp/openai-codex/gpt-6-luna");
});

test("ksiega prints a short table from the repo ledger and from the global ledger", async () => {
  const path = project();
  executable(join(path, "..", "bin"), `console.log(${JSON.stringify(usage)});`);
  const directory = job(path, "shown");
  await ran(directory, "queen-0", usage);
  save(directory, path, "shown", "complete");
  recordLedger(directory);
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line) => { printed.push(String(line)); });
  ledgerMain(["ksiega", "--repo", path, "--last", "1"]);
  const repoTable = printed.join("\n");
  printed.length = 0;
  ledgerMain(["ksiega", "--last", "1"]);
  spy.mockRestore();
  for (const table of [repoTable, printed.join("\n")]) {
    expect(table).toContain("wynik");
    expect(table).toContain("wywołania");
    expect(table).toContain("complete");
    expect(table).toContain("shown");
    expect(table).toContain("3/4");
    expect(table).toContain("queen:omp/openai-codex/gpt-6-luna");
    expect(table).not.toContain("0/0");
  }
});

test("ksiega --last 0 hides completed rows", () => {
  const path = project();
  const directory = job(path, "hidden");
  save(directory, path, "hidden", "complete");
  recordLedger(directory);
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line) => { printed.push(String(line)); });
  try {
    ledgerMain(["ksiega", "--last", "0"]);
  } finally {
    spy.mockRestore();
  }
  expect(printed).toHaveLength(1);
  expect(printed.join("\n")).not.toContain("hidden");
});

test("an unfinished phase writes nothing", () => {
  const path = project();
  const directory = job(path, "live");
  save(directory, path, "live", "queen");
  recordLedger(directory);
  expect(() => readFileSync(repoLedger(directory))).toThrow();
  expect(() => readFileSync(join(caissaHome(), "ksiega.jsonl"))).toThrow();
});
