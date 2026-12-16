import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { caissaHome, object } from "./shared.ts";
import { jobStateRoot } from "./workspace.ts";
import { buildReport } from "./report.ts";

type AddonRecord = { kind: "skills" | "mcp"; name: string; source: unknown; version: string; cached: boolean };
export type LedgerPlayer = { consider?: number; answers?: number; go?: number };
export type LedgerEntry = {
  key: string;
  date: string;
  repo: string;
  id: string;
  result: string;
  models: string[];
  tools: string[];
  skills: string[];
  mcp: string[];
  addons: AddonRecord[];
  stages: Record<string, number>;
  rounds: number | null;
  calls: number;
  player: LedgerPlayer;
  tokens: { input: number | null; output: number | null; costUsd: number | null };
  reason: string | null;
  problem: string | null;
  // resume --preview (2026-10-25): marks jobs that went through a preview fix, to measure it.
  previewFix?: true;
};

const deliveryTerminal: Record<string, true> = { complete: true, blocked: true, triage: true };
const consultationTerminal: Record<string, true> = { "needs-decision": true, "awaiting-go": true, blocked: true };

type Call = {
  event?: string;
  label?: string;
  client?: string;
  model?: string;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
};

// Identity is the completion, not updatedAt: report/close rewrite that timestamp; resume rotates token.
function ledgerKey(kind: string, repo: string, id: string, token: string, generation: string, result: string): string {
  return createHash("sha256").update([kind, repo, id, token, generation, result].join("\0")).digest("hex");
}

function warn(target: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Księga: nie dopisano ${target} (${message}). Ponowne zakończenie uzupełni brakujący wpis.`);
}

function readJSON(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return object(value) ? value : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function present(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readCalls(directory: string): Call[] {
  let raw = "";
  try { raw = readFileSync(join(directory, "calls.jsonl"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const calls: Call[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (object(value)) calls.push(value as Call);
    } catch { /* a torn append is not an invocation */ }
  }
  return calls;
}

function figure(label: string): string {
  const head = label.split("-")[0] ?? label;
  if (head === "recon" || head === "synthesis") return "king";
  if (head === "feasibility") return "queen";
  return head;
}

function usedModels(calls: Call[]): string[] {
  const models = new Set<string>();
  for (const call of calls) {
    if (typeof call.client !== "string" || typeof call.model !== "string" || typeof call.label !== "string") continue;
    models.add(`${figure(call.label)}:${call.client}/${call.model}`);
  }
  return [...models];
}

function tokenTotals(calls: Call[]): LedgerEntry["tokens"] {
  const totals: LedgerEntry["tokens"] = { input: null, output: null, costUsd: null };
  for (const call of calls) {
    if (typeof call.inputTokens === "number" && Number.isFinite(call.inputTokens)) totals.input = (totals.input ?? 0) + call.inputTokens;
    if (typeof call.outputTokens === "number" && Number.isFinite(call.outputTokens)) totals.output = (totals.output ?? 0) + call.outputTokens;
    if (typeof call.costUsd === "number" && Number.isFinite(call.costUsd)) totals.costUsd = (totals.costUsd ?? 0) + call.costUsd;
  }
  return totals;
}

function metricStages(metrics: unknown): Record<string, number> | undefined {
  if (!object(metrics) || !object(metrics.stages)) return;
  const stages: Record<string, number> = {};
  for (const [name, ms] of Object.entries(metrics.stages)) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) continue;
    stages[name.replace(/Ms$/, "")] = Math.round(ms / 1000);
  }
  return stages;
}

function playerInputs(directory: string, revision: number | undefined, approval: unknown): LedgerPlayer {
  const player: LedgerPlayer = {};
  const request = revision === undefined ? undefined : readJSON(join(directory, "deliberation", String(revision), "packet/request.json"));
  if (revision !== undefined) player.consider = 1;
  if (request && Array.isArray(request.answers)) player.answers = request.answers.filter((answer) => typeof answer === "string").length;
  if (typeof approval === "string" && approval.trim()) player.go = 1;
  return player;
}

function finish(kind: string, repo: string, id: string, token: string, generation: string, result: string, date: string, directory: string, revision: number | undefined, approval: unknown, metrics: unknown, rounds: number | null, state: Record<string, unknown> = {}): LedgerEntry {
  const journal = readCalls(directory);
  const started = journal.filter((call) => call.event === "start");
  const calls = journal.filter((call) => call.event === "end");
  const stages: Record<string, number> = {};
  if (!metrics) for (const call of calls) {
    if (typeof call.label !== "string" || typeof call.durationMs !== "number") continue;
    const stage = call.label.split("-")[0]!;
    stages[stage] = (stages[stage] ?? 0) + call.durationMs;
  }
  const brief = kind === "delivery" && started.some(call => call.label?.startsWith("worker-"))
    ? readJSON(join(directory, "approved/brief.json")) : undefined;
  return {
    key: ledgerKey(kind, repo, id, token, generation, result),
    date, repo, id, result,
    models: usedModels(started),
    tools: brief?.tools as string[] ?? [],
    skills: brief?.skills as string[] ?? [],
    mcp: brief?.mcp as string[] ?? [],
    addons: kind === "delivery" ? readJSON(join(directory, "evidence/addons.json"))?.records as AddonRecord[] ?? [] : [],
    stages: metricStages(metrics ?? { stages }) ?? {},
    rounds,
    calls: started.length,
    player: playerInputs(directory, revision, approval),
    tokens: tokenTotals(calls),
    reason: present(state.reason) ?? null,
    problem: present(state.problem)?.slice(0, 500) ?? null,
    ...(state.previewFix ? { previewFix: true as const } : {}),
  };
}

function buildEntry(directory: string): LedgerEntry | undefined {
  const run = readJSON(join(directory, "run.json"));
  if (run) {
    const phase = String(run.phase);
    if (!deliveryTerminal[phase]) return;
    const id = present(run.id), repo = present(run.project), token = present(run.token), date = present(run.updatedAt);
    if (!id || !repo || !token || !date || !Number.isInteger(run.attempt)) throw new Error("Run state is missing id, project, token, updatedAt or attempt.");
    const result = phase === "blocked" && run.requiresDecision === true ? "odmowa" : phase;
    const discussion = readJSON(join(directory, "deliberation.json"));
    const revision = discussion && Number.isInteger(discussion.revision) ? discussion.revision as number : undefined;
    const rounds = object(run.metrics) && typeof run.metrics.rounds === "number" ? run.metrics.rounds : null;
    return finish("delivery", repo, id, token, String(run.attempt), result, date, directory, revision, run.approval, run.metrics, rounds, run);
  }
  const discussion = readJSON(join(directory, "deliberation.json"));
  if (!discussion || !consultationTerminal[String(discussion.phase)]) return;
  const id = present(discussion.id), repo = present(discussion.project), token = present(discussion.token), date = present(discussion.updatedAt);
  if (!id || !repo || !token || !date || !Number.isInteger(discussion.revision)) throw new Error("Deliberation state is missing id, project, token, updatedAt or revision.");
  return finish("consultation", repo, id, token, String(discussion.revision), String(discussion.phase), date, directory, discussion.revision as number, undefined, undefined, discussion.revision as number);
}

function storedLine(path: string, key: string): string | undefined {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return raw.split("\n").find((row) => {
    try { return JSON.parse(row).key === key; } catch { return false; }
  });
}

export function recordLedger(directory: string): void {
  let entry: LedgerEntry | undefined;
  try { entry = buildEntry(directory); }
  catch (error) { warn(directory, error); return; }
  if (!entry) return;
  const line = JSON.stringify(entry) + "\n";
  for (const sink of [join(dirname(resolve(directory)), "ksiega.jsonl"), join(caissaHome(), "ksiega.jsonl")]) {
    try {
      mkdirSync(dirname(sink), { recursive: true });
      if (!storedLine(sink, entry.key)) appendFileSync(sink, line);
    }
    catch (error) { warn(sink, error); }
  }
}

export function readEntries(path: string): LedgerEntry[] {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries: LedgerEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (object(value) && typeof value.key === "string") entries.push(value as LedgerEntry);
    } catch { /* skip a torn row */ }
  }
  return entries;
}

function printTable(rows: LedgerEntry[]) {
  const header = ["data", "wynik", "id", "repo", "rundy", "wywołania", "tokeny", "modele"];
  const body = rows.map((row) => [
    row.date,
    row.result,
    row.id,
    row.repo.split("/").filter(Boolean).pop() ?? row.repo,
    row.rounds === null ? "—" : String(row.rounds),
    String(row.calls),
    row.tokens?.input == null && row.tokens?.output == null ? "—" : `${row.tokens?.input ?? "—"}/${row.tokens?.output ?? "—"}`,
    row.models.join(","),
  ]);
  const widths = header.map((name, index) => Math.max(name.length, ...body.map((line) => line[index]!.length)));
  const format = (cells: string[]) => cells.map((cell, index) => cell.padEnd(widths[index]!)).join("  ");
  console.log(format(header));
  for (const line of body) console.log(format(line));
  const latestByJob = new Map<string, LedgerEntry>();
  for (const row of rows) latestByJob.set(JSON.stringify([row.repo, row.id]), row);
  const reasons: Record<string, number> = {};
  for (const row of latestByJob.values()) if (row.reason) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
  if (Object.keys(reasons).length) console.log(`powody: ${Object.entries(reasons).map(([reason, count]) => `${reason} ${count}`).join(", ")}`);
}

export function ledgerMain(args: string[]): number {
  const argv = args[0] === "ksiega" ? args.slice(1) : args;
  const { values } = parseArgs({
    args: argv, allowPositionals: false, strict: true,
    options: { repo: { type: "string" }, last: { type: "string" }, raport: { type: "boolean" }, dni: { type: "string" }, zapisz: { type: "boolean" } },
  });
  if (values.dni !== undefined && !values.raport) throw new Error("ksiega --dni działa tylko z --raport.");
  if (values.zapisz && !values.raport) throw new Error("ksiega --zapisz działa tylko z --raport.");
  if (values.raport && (values.repo !== undefined || values.last !== undefined)) throw new Error("ksiega --raport czyta globalną księgę; bez --repo i --last.");
  const path = values.repo ? join(jobStateRoot(resolve(values.repo)), "ksiega.jsonl") : join(caissaHome(), "ksiega.jsonl");
  const rows = readEntries(path);
  const last = values.last === undefined ? rows.length : Number(values.last);
  if (!Number.isInteger(last) || last < 0) throw new Error("ksiega --last wymaga nieujemnej liczby całkowitej.");
  if (!values.raport) {
    printTable(rows.slice(Math.max(0, rows.length - last)));
    return 0;
  }
  const days = values.dni === undefined ? 7 : Number(values.dni);
  if (!Number.isInteger(days) || days <= 0) throw new Error("ksiega --dni wymaga dodatniej liczby całkowitej.");
  const { text, exceeded } = buildReport(rows, Date.now(), days);
  console.log(text);
  if (values.zapisz) {
    const target = join(caissaHome(), "raporty", `${new Date().toISOString().slice(0, 10)}.md`);
    mkdirSync(dirname(target), { recursive: true });
    const temp = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`);
    writeFileSync(temp, text);
    renameSync(temp, target);
  }
  return exceeded ? 2 : 0;
}
