import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { allowedWorkerTools, modelFamily, modelSelection, validateStageModel } from "./outcome.ts";
import type { Model } from "./outcome.ts";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { defaultTimeouts, timeoutMs } from "./shared.ts";
import { processAlive, processJournal, processLive, reapOrphans } from "./recovery.ts";
import { writeMap } from "./mapa.ts";

export type Controller = { host: string; socket: string; token: string; controller?: number; controllerStart?: string; pane?: string; terminal?: string; herdrWorkspace?: string; closed?: boolean; kingPane?: string };
type Pane = { pane_id: string; terminal_id: string; tab_id: string; workspace_id: string; label?: string | null; title?: string | null };
type HerdrResult = {
  pane?: Pane;
  root_pane?: Pane;
  panes?: Pane[];
  tab?: { tab_id: string; label: string; pane_count: number };
  tabs?: { tab_id: string; label: string; pane_count: number }[];
  process_info?: { foreground_process_group_id: number; shell_pid: number };
};

// A crashed transition is never silently stolen. The claim names its owner so status can tell a live inspect from a SIGKILL leftover.
export async function transition<T>(directory: string, action: () => Promise<T>): Promise<T> {
  const path = join(directory, "transition.claim");
  writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }), { flag: "wx" });
  try { return await action(); }
  finally { unlinkSync(path); }
}

function nativeCommand(name: string): string {
  const path = Bun.which(name, { PATH: process.env.PATH });
  if (!path) throw new Error(`Missing native client: ${name}`);
  return path;
}

export type HerdrContext = { kind: "tui"; socket: string; caller?: string } | { kind: "app"; socket: string; caller: string };
// Old Herdr (TUI) wins: a TUI server started from a Herdr app terminal hands its panes stale HC_* (/proc/<herdr server>/environ:
// HC_TERMINAL_ID=t1j), while an hc terminal never inherits the client's HERDR_*. HERDR_* typed into an hc terminal without a pane
// (the 2026-11-21 workaround) would put controllers on the TUI focus with no wake, so it is no context at all.
export function herdrContext(): HerdrContext | undefined {
  const env = process.env;
  if (env.HERDR_ENV === "1") {
    if (!env.HERDR_SOCKET_PATH || (!env.HERDR_PANE_ID && env.HC_TERMINAL_ID)) return undefined;
    return { kind: "tui", socket: env.HERDR_SOCKET_PATH, caller: env.HERDR_PANE_ID || undefined };
  }
  return env.HC_TERMINAL_ID && env.HC_TERMINAL_SOCKET ? { kind: "app", socket: env.HC_TERMINAL_SOCKET, caller: env.HC_TERMINAL_ID } : undefined;
}

// Herdr app CLI. Errors are JSON on stderr ({"error":{"kind","message"}}); kind not_found stays readable in the message.
export function hc(args: string[], timeout = 10000): Record<string, unknown> {
  const result = Bun.spawnSync([nativeCommand("hc"), ...args, "--json"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    let detail = stderr || `exit ${result.exitCode}`;
    try { const error = (JSON.parse(stderr) as { error: { kind: string; message: string } }).error; detail = `${error.kind}: ${error.message}`; } catch { /* plain text */ }
    throw Object.assign(new Error(`hc ${args[0]}: ${detail}`), { killed: result.exitCode === null && !result.exitedDueToTimeout, exit: result.exitCode });
  }
  const response: unknown = JSON.parse(result.stdout.toString() || "{}");
  if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Unexpected Herdr app response.");
  return response as Record<string, unknown>;
}

type HcTerminal = { state?: string; pid?: number; created_ms?: number; labels?: Record<string, string>; foreground?: { pid?: number } };
const notFound = (error: unknown) => /not_found/.test(error instanceof Error ? error.message : String(error));

function herdr(args: string[]): HerdrResult {
  if (herdrContext()?.kind !== "tui") throw new Error("Execution control requires a Herdr-managed terminal.");
  const result = Bun.spawnSync([nativeCommand("herdr"), ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 10000 });
  if (result.exitCode !== 0) throw Object.assign(new Error(`herdr ${args.slice(0, 2).join(" ")}: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}`),
    { killed: result.exitCode === null && !result.exitedDueToTimeout });
  // This operation can acknowledge submission without a JSON body.
  if (args[0] === "pane" && args[1] === "run" && !result.stdout.toString().trim()) return {};
  const response = JSON.parse(result.stdout.toString()) as { result?: HerdrResult };
  if (!response?.result || typeof response.result !== "object") throw new Error("Unexpected Herdr response.");
  return response.result;
}

export function sameServer(run: Controller) {
  const context = herdrContext();
  return Boolean(context) && run.host === hostname() && run.socket === context!.socket;
}

export function observedController(run: Controller, directory: string, strictPid = false): "running" | "stopped" | "unknown" {
  if (!sameServer(run) || !run.controller) return "unknown";
  const ps = Bun.which("ps", { PATH: process.env.PATH });
  if (!ps) return "unknown";
  try {
    const result = Bun.spawnSync([ps, "-p", String(run.controller), "-o", "command="], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 5000 });
    if (result.exitCode !== 0 && (result.exitCode !== 1 || result.stdout.toString().trim())) return "unknown";
    // Q12: a later process under the saved PID (restart, PID wrap) is not this job's controller; no recorded start keeps the old answer.
    if (strictPid) return (result.stdout.toString().trim() || processAlive(run.controller)) && (run.controllerStart === undefined || processLive(run.controller, run.controllerStart)) ? "running" : "stopped";
    const command = result.stdout.toString();
    return command.includes(directory) && command.includes(run.token) ? "running" : "stopped";
  } catch { return "unknown"; }
}

// undefined: this server did not confirm the pane (timeout, server error, missing fields). true: shell only, or the pane is not found.
// A foreign socket is not decided here. controllerGone refuses it first; asking this server is not proof that pane is idle.
export function paneIdle(run: Controller): boolean | undefined {
  if (!run.pane) return undefined;
  if (herdrContext()?.kind === "app") {
    try {
      const terminal = hc(["get", run.pane]) as HcTerminal;
      // No state is no confirmation; another created_ms is a foreign terminal on a reused address (same guard as closePane).
      if (typeof terminal.state !== "string" || String(terminal.created_ms) !== run.terminal) return undefined;
      if (terminal.state !== "live") return true;
      if (!Number.isInteger(terminal.pid) || !Number.isInteger(terminal.foreground?.pid)) return undefined;
      return terminal.foreground!.pid === terminal.pid;
    } catch (error) { return notFound(error) ? true : undefined; }
  }
  try {
    if (run.herdrWorkspace) {
      const panes = herdr(["pane", "list", "--workspace", run.herdrWorkspace]).panes;
      if (!panes) return undefined;
      if (!panes.some((pane) => pane.pane_id === run.pane)) return true;
    }
    const info = herdr(["pane", "process-info", "--pane", run.pane]).process_info;
    if (!info || !Number.isInteger(info.shell_pid) || !Number.isInteger(info.foreground_process_group_id)) return undefined;
    return info.foreground_process_group_id === info.shell_pid;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /not found/i.test(message) ? true : undefined;
  }
}

export function callerPaneArgs(): string[] {
  const pane = process.env.HERDR_PANE_ID;
  return ["pane", "current", ...(pane ? ["--pane", pane] : ["--current"])];
}

export function createPane(project: string, id: string): { pane: string; terminal: string; herdrWorkspace?: string } {
  const context = herdrContext();
  if (context?.kind === "app") {
    // Herdr app arranges its window; the king's space label alone shows the controller beside the king. A shell (not the controller argv)
    // gets the player's profile PATH like a TUI pane. --rm removes the terminal on every end, including the controller closing itself.
    const space = (hc(["get", context.caller]) as HcTerminal).labels?.["herdr.space"];
    const created = hc(["run", "--bg", "--cwd", project, "--outlive-parent", "--no-notify", "--rm", "--label", `caissa.job=${id}`, ...(space ? ["--label", `herdr.space=${space}`] : [])]);
    if (typeof created.address !== "string") throw new Error("Herdr did not return an owned pane identity; do not repeat dispatch.");
    try {
      const terminal = hc(["get", created.address]) as HcTerminal;
      if (!Number.isInteger(terminal.created_ms)) throw new Error("Herdr app did not return the terminal identity.");
      return { pane: created.address, terminal: String(terminal.created_ms) };
    } catch (error) {
      try { hc(["kill", created.address]); } catch { /* --rm already removed it, or the core is gone */ }
      throw error;
    }
  }
  const caller = herdr(callerPaneArgs()).pane;
  if (!caller?.tab_id || !caller.workspace_id) throw new Error("Herdr did not identify the calling pane and tab.");
  const panes = herdr(["pane", "list", "--workspace", caller.workspace_id]).panes;
  if (!panes) throw new Error("Herdr did not return the live pane list.");
  const caissa = panes.filter((pane) => (pane.label ?? "").startsWith("♛ ") || (pane.title ?? "").startsWith("♛ "));
  const besideKing = caissa.filter((pane) => pane.tab_id === caller.tab_id && pane.pane_id !== caller.pane_id);
  let pane: Pane | undefined;
  if (besideKing.length < 2) {
    pane = herdr(["pane", "split", besideKing[0]?.pane_id ?? caller.pane_id, "--direction", besideKing.length ? "down" : "right", "--ratio", "0.5", "--cwd", project, "--no-focus"]).pane;
  } else {
    const tabs = herdr(["tab", "list", "--workspace", caller.workspace_id]).tabs;
    if (!tabs) throw new Error("Herdr did not return the live tab list.");
    const available = tabs.find((tab) => tab.label === "♛ caissa" && tab.tab_id !== caller.tab_id &&
      tab.pane_count < 4 && panes.filter((item) => item.tab_id === tab.tab_id).every((item) => caissa.includes(item)));
    const occupants = available ? caissa.filter((item) => item.tab_id === available.tab_id) : [];
    if (!occupants.length) {
      pane = herdr(["tab", "create", "--label", "♛ caissa", "--cwd", project, "--no-focus"]).root_pane;
    } else {
      // Overflow fill follows occupant count, not rects: 1 right, 2 first down, 3 second down.
      const target = occupants[occupants.length === 3 ? 1 : 0]!;
      pane = herdr(["pane", "split", target.pane_id, "--direction", occupants.length === 1 ? "right" : "down", "--ratio", "0.5", "--cwd", project, "--no-focus"]).pane;
    }
  }
  if (!pane?.pane_id || !pane.terminal_id) throw new Error("Herdr did not return an owned pane identity; do not repeat dispatch.");
  // Split and tab create have no pane label; a failed rename must not leave an untracked pane.
  try { herdr(["pane", "rename", pane.pane_id, `♛ ${id}`]); }
  catch (error) { herdr(["pane", "close", pane.pane_id]); throw error; }
  return { pane: pane.pane_id, terminal: pane.terminal_id, herdrWorkspace: caller.workspace_id };
}

// Caller persists the pane identity before submission: an uncertain response is never retried.
export function submitController(pane: string, argv: string[]) {
  const command = argv.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  if (herdrContext()?.kind === "app") hc(["send", pane, command], 30000);
  else herdr(["pane", "run", pane, command]);
}

export function closePane(run: Controller, self = false, persist?: () => void) {
  if (!sameServer(run) || !run.pane) throw new Error("Only an owned pane on its original Herdr server can be closed.");
  if (run.closed) return;
  if (herdrContext()?.kind === "app") {
    let terminal: HcTerminal;
    try { terminal = hc(["get", run.pane]) as HcTerminal; }
    catch (error) { if (notFound(error)) { run.closed = true; return; } throw error; }
    if (String(terminal.created_ms) !== run.terminal || !Number.isInteger(terminal.pid) ||
        (terminal.foreground?.pid !== terminal.pid && !(self && run.controller === process.pid && process.env.HC_TERMINAL_ID === run.pane))) throw new Error("Pane ownership changed or the foreground is not its shell; refusing to close it.");
    run.closed = true; persist?.();
    try { hc(["kill", run.pane]); } catch (error) {
      // --rm removes the terminal during the kill, so the reply is not_found ("was removed"); a self-close dies by the hangup instead.
      if (notFound(error) || (self && (error as { killed?: boolean }).killed)) return;
      run.closed = false; persist?.(); throw error;
    }
    return;
  }
  if (run.herdrWorkspace) {
    const panes = herdr(["pane", "list", "--workspace", run.herdrWorkspace]).panes;
    if (!panes) throw new Error("Herdr did not return the live pane list.");
    if (!panes.some((pane) => pane.pane_id === run.pane)) { run.closed = true; return; }
  }
  const pane = herdr(["pane", "get", run.pane]).pane;
  const info = herdr(["pane", "process-info", "--pane", run.pane]).process_info;
  if (!pane || !info || pane.terminal_id !== run.terminal || !Number.isInteger(info.shell_pid) ||
      (info.foreground_process_group_id !== info.shell_pid && !(self && run.controller === process.pid && process.env.HERDR_PANE_ID === run.pane))) throw new Error("Pane ownership changed or the foreground is not its shell; refusing to close it.");
  // Closing its own pane ends this process, so closed is persisted first and undone if the close fails.
  run.closed = true; persist?.();
  try { herdr(["pane", "close", run.pane]); } catch (error) {
    // Closing the controller's own terminal hangs up the CLI by a signal before its reply, and every later herdr call dies the same way: that death is the close.
    if (self && (error as { killed?: boolean }).killed) return;
    run.closed = false; persist?.(); throw error;
  }
}

// Pane that ran deliver/consider; CAISSA_WAKE=0 opts out at dispatch time, since the controller pane has its own env.
export function callerPane(): string | undefined {
  return process.env.CAISSA_WAKE === "0" ? undefined : herdrContext()?.caller;
}

// Best effort: a missing pane or failed prompt never changes the job outcome.
// herdr agent prompt lands in the king pane as typed text, indistinguishable from the player; the fixed prefix says it is the controller.
export const wakePrefix = "[Caissa wake — nie gracz]";
// Returns a one-line failure for the caller to put in run.warnings (status shows it); undefined when the king was woken or the wake was skipped on purpose.
export async function wakeKing(pane: string | undefined, text: string, evidence: string): Promise<string | undefined> {
  const context = herdrContext();
  if (!pane || !context) return;
  const message = `${wakePrefix} ${text}`;
  const herdrPath = Bun.which("herdr", { PATH: process.env.PATH });
  const run = (args: string[], timeout: number) => herdrPath ? Bun.spawnSync([herdrPath, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout }) : undefined;
  const attempts: { argv: string[]; exit: number | null; detail: string; at: string }[] = [];
  let skipped: string | undefined;
  if (context.kind === "app") {
    // hc send waits up to 60 s for the player's unfinished draft; a failed send may still have landed, so it is never repeated.
    const detail = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
    try { hc(["get", pane], 5000); } catch (error) { skipped = notFound(error) ? `pane ${pane} not found` : `pane ${pane} unreadable: ${detail(error)}`; }
    if (!skipped) {
      const argv = ["send", pane, message], at = new Date().toISOString();
      try { hc(argv, 90000); attempts.push({ argv: ["hc", ...argv], exit: 0, detail: "", at }); }
      catch (error) { attempts.push({ argv: ["hc", ...argv], exit: (error as { exit?: number | null }).exit ?? null, detail: detail(error), at }); }
    }
  } else if (run(["pane", "get", pane], 5000)?.exitCode !== 0) skipped = `pane ${pane} not found`;
  else for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    const argv = ["agent", "prompt", pane, message, "--wait", "--until", "working", "--timeout", "13000"];
    const result = run(argv, 15000);
    const output = result ? `${result.stderr.toString()}${result.stdout.toString()}`.trim() : "";
    attempts.push({ argv: ["herdr", ...argv], exit: result?.exitCode ?? null, detail: output.slice(0, 500), at: new Date().toISOString() });
    if (result?.exitCode === 0) break;
    // The old TUI never detects an agent in the king pane, so agent prompt cannot work; paste the text instead, once, because the text may already have landed.
    if (output.includes("agent_not_found")) {
      for (const fallback of [["pane", "send-text", pane, message], ["pane", "send-keys", pane, "Enter"]]) {
        const sent = run(fallback, 5000);
        attempts.push({ argv: ["herdr", ...fallback], exit: sent?.exitCode ?? null, detail: sent?.stderr.toString().trim().slice(0, 500) ?? "", at: new Date().toISOString() });
        if (sent?.exitCode !== 0) break;
      }
      break;
    }
    if (attempt === 0) await Bun.sleep(Math.max(0, 15000 - (Date.now() - started)));
  }
  const woke = attempts.at(-1)?.exit === 0;
  try { writeFileSync(evidence, JSON.stringify({ pane, message, skipped, attempts, woke }, null, 2)); }
  catch { /* evidence directory may be gone after cleanup; the wake itself already happened */ }
  if (!woke) return `Nie obudzono króla (panel ${pane}): ${skipped ?? attempts.at(-1)?.detail ?? "brak herdr"}. Sprawdź status ręcznie.`;
}

export function preflightModels(declared: Model[]) {
  const models = declared.flatMap((model) => model.fallback ? [model, model.fallback] : [model]);
  const clients = new Set(models.map((model) => model.client));
  const selections = models.flatMap(model => {
    const selection = modelSelection(model);
    return model.client === "omp" ? [selection, ...(model.prewalkInto === undefined ? [] : [modelSelection({ client: "omp", model: model.prewalkInto })])] : [];
  });
  for (const client of clients) nativeCommand(client);
  for (const provider of new Set(selections.map(selection => selection.provider))) {
    const result = Bun.spawnSync([nativeCommand("omp"), "models", provider, "--json"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
    if (result.exitCode !== 0) throw new Error(`Cannot verify OMP model catalog/login for ${provider}; no fallback.`);
    let catalog: unknown;
    try { catalog = JSON.parse(result.stdout.toString()); }
    catch { throw new Error(`Invalid OMP model catalog for ${provider}; cannot verify availability/login.`); }
    const entries = catalog && typeof catalog === "object" && "models" in catalog && Array.isArray(catalog.models) ? catalog.models : undefined;
    if (!entries) throw new Error(`Invalid OMP model catalog for ${provider}; cannot verify availability/login.`);
    for (const selection of selections.filter(selection => selection.provider === provider)) {
      // OMP's catalog exposes authenticated, enabled models only.
      if (!entries.some(entry => entry && typeof entry === "object" && entry.selector === selection.selector)) throw new Error(`Requested model is not available in OMP catalog: ${selection.selector}. Check ${provider} login and model availability; no fallback.`);
    }
  }
  if (clients.has("agy")) {
    // `agy models` lists what the signed-in account can use; it fails without a login.
    const result = Bun.spawnSync([nativeCommand("agy"), "models"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 30000 });
    if (result.exitCode !== 0) throw new Error("Cannot verify agy login and models; run `agy` once and sign in. No fallback.");
    const available = new Set(result.stdout.toString().split("\n").map((line) => line.split("\t")[0]!.trim()).filter(Boolean));
    for (const model of models.filter((model) => model.client === "agy")) {
      if (!available.has(model.model)) throw new Error(`Requested model is not available in agy: ${model.model}. Check \`agy models\`; no fallback.`);
    }
  }
  if (clients.has("claude")) {
    const result = Bun.spawnSync([nativeCommand("claude"), "auth", "status"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 10000 });
    if (result.exitCode !== 0) throw new Error("Claude subscription authentication is unavailable.");
    const auth = JSON.parse(result.stdout.toString());
    if (!auth.loggedIn || auth.authMethod !== "claude.ai") throw new Error("Native Claude must use subscription login, not API billing.");
  }
}

export type Usage = { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
export type ProcessOptions = {
  argv: string[]; cwd: string; stdout: string; stderr: string; timeoutMs: number;
  env?: NodeJS.ProcessEnv; signal?: AbortSignal; onStart?: (pid: number) => void; stdin?: string;
  // Test seam. Production omits it. arm must not invoke the callback before returning.
  awake?: { nowMs: () => number; arm: (callback: () => void, delayMs: number) => () => void };
};
const emptyUsage = (): Usage => ({ inputTokens: null, outputTokens: null, costUsd: null });
function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function sumUsage(parts: Usage[]): Usage {
  const pick = (key: keyof Usage) => {
    const values = parts.map(part => part[key]).filter((value): value is number => value !== null);
    return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
  };
  return { inputTokens: pick("inputTokens"), outputTokens: pick("outputTokens"), costUsd: pick("costUsd") };
}
function ompMessageUsage(message: unknown): Usage | undefined {
  if (!message || typeof message !== "object") return;
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant" || !record.usage || typeof record.usage !== "object" || Array.isArray(record.usage)) return;
  const usage = record.usage as Record<string, unknown>;
  if (typeof usage.input !== "number" && typeof usage.output !== "number" && (typeof usage.cost !== "object" || usage.cost === null)) return;
  const cost = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>).total : undefined;
  return { inputTokens: numberOrNull(usage.input), outputTokens: numberOrNull(usage.output), costUsd: numberOrNull(cost) };
}
function ompMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return;
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant" || !Array.isArray(record.content)) return;
  const parts = record.content.flatMap(block => {
    if (!block || typeof block !== "object") return [];
    const item = block as Record<string, unknown>;
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  });
  return parts.length === 0 ? undefined : parts.join("\n");
}
// Text mode has no usage. Only the verified --mode json events carry it; a worker report is not an event.
function ompEnvelope(raw: string): { events: boolean; usage: Usage; text?: string } {
  const turns: Usage[] = [];
  const terminal: Usage[] = [];
  let events = false;
  let text: string | undefined;
  let terminalText: string | undefined;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const record = event as Record<string, unknown>;
    if (record.type === "message_end") {
      events = true;
      const usage = ompMessageUsage(record.message);
      if (usage) turns.push(usage);
      const body = ompMessageText(record.message);
      if (body !== undefined) text = body;
    } else if (record.type === "agent_end" && Array.isArray(record.messages)) {
      events = true;
      for (const message of record.messages) {
        const usage = ompMessageUsage(message);
        if (usage) terminal.push(usage);
        const body = ompMessageText(message);
        if (body !== undefined) terminalText = body;
      }
    }
  }
  return { events, usage: sumUsage(turns.length > 0 ? turns : terminal), text: text ?? terminalText };
}
function claudeUsage(raw: string): Usage | undefined {
  let payload: unknown;
  try { payload = JSON.parse(raw.trim()); } catch { return; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  // Worker JSON can contain token-like fields. Require the print result envelope.
  if (record.type !== "result" || typeof record.subtype !== "string" || typeof record.session_id !== "string") return;
  const usage = record.usage && typeof record.usage === "object" && !Array.isArray(record.usage) ? record.usage as Record<string, unknown> : {};
  return { inputTokens: numberOrNull(usage.input_tokens), outputTokens: numberOrNull(usage.output_tokens), costUsd: numberOrNull(record.total_cost_usd) };
}
// agy --output-format stream-json ends with {"event":"result","result":{status, response, error?, structured_output?, usage}}.
type AgyResult = { status?: unknown; response?: unknown; error?: unknown; structured_output?: unknown; usage?: Record<string, unknown> };
export function agyResult(raw: string): AgyResult | undefined {
  for (const line of raw.split("\n").reverse()) {
    if (!line.startsWith('{"event":"result"')) continue;
    try {
      const result = JSON.parse(line).result;
      if (result && typeof result === "object" && !Array.isArray(result)) return result as AgyResult;
    } catch { continue; }
  }
}
function extractUsage(model: Model, raw: string): Usage {
  if (model.client === "claude") return claudeUsage(raw) ?? emptyUsage();
  if (model.client === "agy") {
    const usage = agyResult(raw)?.usage;
    return usage ? { inputTokens: numberOrNull(usage.input_tokens), outputTokens: numberOrNull(usage.output_tokens), costUsd: null } : emptyUsage();
  }
  const envelope = ompEnvelope(raw);
  return envelope.events ? envelope.usage : emptyUsage();
}
function awaitProcess(child: ChildProcess, options: ProcessOptions, limit: number): Promise<{ pid: number; exit: number }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ pid: number; exit: number }>();
  let failure: unknown;
  let settled = false;
  const fail = (error: unknown) => { failure ??= error; };
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") fail(error);
    }
  };
  // Bun 1.4.2 performance.now uses Rust Instant: Darwin CLOCK_UPTIME_RAW /
  // Linux CLOCK_MONOTONIC, both excluding sleep; its timer queue is separate.
  const readAwake = options.awake?.nowMs ?? (() => performance.now());
  const arm = options.awake?.arm ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  });
  const started = readAwake();
  let cancel = () => {};
  // setTimeout follows CLOCK_MONOTONIC and can fire on wake. Kill only after awake time reaches the limit.
  const onTimer = () => {
    if (settled || failure) return;
    const elapsed = readAwake() - started;
    if (elapsed < limit) {
      cancel = arm(onTimer, Math.max(1, Math.ceil(limit - elapsed)));
      return;
    }
    fail(new Error(`timeout after ${limit}ms; see ${options.stdout} and ${options.stderr}. No automatic retry.`));
    killGroup();
  };
  const abort = () => {
    fail(new Error(`timeout or cancellation: ${String(options.signal?.reason)}; see ${options.stdout} and ${options.stderr}. No automatic retry.`));
    killGroup();
  };
  cancel = arm(onTimer, limit);
  options.signal?.addEventListener("abort", abort, { once: true });
  const finish = () => {
    settled = true;
    cancel();
    options.signal?.removeEventListener("abort", abort);
  };
  child.once("spawn", () => {
    try { options.onStart?.(child.pid!); }
    catch (error) { fail(error); killGroup(); }
    if (options.signal?.aborted) abort();
  });
  child.once("error", (error) => {
    fail(error); finish();
    killGroup(); reject(failure);
  });
  child.once("close", (code) => {
    finish();
    killGroup();
    if (failure) reject(failure);
    else resolve({ pid: child.pid!, exit: code ?? 128 });
  });
  if (options.stdin !== undefined) {
    // EPIPE: the child closed stdin before reading all of it. Its exit code decides the run, not this write.
    // Linux reports it when a fast child exits first; macOS usually buffered the prompt in time (T163).
    child.stdin!.once("error", (error: NodeJS.ErrnoException) => { if (error.code === "EPIPE") return; fail(error); killGroup(); });
    child.stdin!.end(options.stdin);
  }
  return promise;
}
function openLogs(stdout: string, stderr: string): [number, number] {
  const out = openSync(stdout, "w");
  try { return [out, openSync(stderr, "w")]; }
  catch (error) { closeSync(out); throw error; }
}

// Detached POSIX groups include children; never leave a writing descendant behind.
export async function runProcess(options: ProcessOptions): Promise<{ pid: number; exit: number }> {
  const limit = timeoutMs(options.timeoutMs, defaultTimeouts.agentMs);
  options.signal?.throwIfAborted();
  const journal = processJournal(options.stdout);
  try {
    const [stdout, stderr] = openLogs(options.stdout, options.stderr);
    let child: ChildProcess;
    try {
      child = spawn(options.argv[0], options.argv.slice(1), {
        cwd: options.cwd, env: options.env, detached: true,
        stdio: [options.stdin === undefined ? "ignore" : "pipe", stdout, stderr],
      });
      // Persist before yielding to spawn/signal callbacks, so stop can find this group.
      if (child.pid) {
        try { journal.started(child.pid); }
        catch (error) { process.kill(-child.pid, "SIGKILL"); throw error; }
      }
    } finally { closeSync(stdout); closeSync(stderr); }
    return await awaitProcess(child, options, limit);
  } finally { journal.stopped(); }
}

export type StageTools = "default" | "none";

function stageToolArgs(model: Model, writable: boolean, tools: StageTools, additionalTools?: string[]): string[] {
  if (tools !== "default" && tools !== "none") throw new Error("Unknown tool mode; queen planning has no read fallback.");
  if (tools !== "default" && (writable || model.prewalkInto)) throw new Error("Constrained tools are only for a read-only stage without prewalk.");
  validateWorkerTools(model, writable ? additionalTools : undefined);
  if (model.client === "omp") {
    // One overlay file for every role without write; --no-tools vs --tools read,glob,grep is argv, not config.
    if (tools === "none") return ["--no-tools", "--no-extensions", "--config", join(import.meta.dir, "omp-read-only.yml")];
    if (!writable) return ["--tools", "read,glob,grep", "--no-extensions", "--config", join(import.meta.dir, "omp-read-only.yml")];
    const selected = "read,glob,grep,write,edit,bash";
    const base = model.prewalkInto ? `${selected},todo` : selected;
    // OMP exposes browser automation through the eval prelude, not a "browser" tool.
    const extras = additionalTools?.map(tool => tool === "browser" ? "eval" : tool);
    return ["--config", join(import.meta.dir, "omp-worker.yml"), "--tools", extras?.length ? `${base},${extras.join(",")}` : base];
  }
  if (tools === "none") return ["--tools", ""];
  const selected = writable ? "Read,Glob,Grep,Write,Edit,Bash" : "Read,Glob,Grep";
  return ["--tools", selected];
}

export function validateWorkerTools(model: Model, tools?: string[]): void {
  if (tools?.length && model.client !== "omp") throw new Error("Brief tools require an omp worker; native claude has no equivalent.");
}

function skillDirectories(project: string) {
  return [join(process.env.HOME || homedir(), ".agents/skills"), join(project, ".agents/skills")];
}

function skillMetadata(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return;
  const frontmatter = readFileSync(path, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatter) return;
  const metadata: unknown = Bun.YAML.parse(frontmatter[1]!);
  if (metadata !== null && typeof metadata === "object") return metadata as Record<string, unknown>;
}


// Keep discovery portable without writing configuration into a player's checkout.
export function workerSkillSettings(model: Model, project: string, skills: string[] = []) {
  if (skills.length && model.client !== "omp") throw new Error("Brief skills require an omp worker.");
  if (new Set(["skrypty", ...skills]).size !== skills.length + 1) throw new Error("Brief skills must be unique, including base skrypty.");
  const customDirectories = skillDirectories(project);
  for (const name of skills) {
    if (!/^(?:agent-control:)?[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error("Invalid brief skill name.");
    const found = customDirectories.some((directory) => {
      const path = existsSync(join(directory, "SKILL.md")) ? join(directory, "SKILL.md") : join(directory, name, "SKILL.md");
      return skillMetadata(path)?.name === name.replace(/^agent-control:/, "");
    });
    if (!found) throw new Error(`Unknown brief skill: ${name}`);
  }
  return { customDirectories, includeSkills: ["skrypty", ...skills.map(name => name.replace(/^agent-control:/, ""))], ignoredSkills: [] };
}

// Use the installed OMP's own readonly discovery/conversion, not another parser
// for every player's provider. Configs stay in memory; never forward stderr or
// include definitions in errors, prompts, argv or Caissa evidence.
// Dynamic imports are required: the OMP installation is selected by PATH at runtime.
export function workerMcpConfigs(model: Model, project: string, names: string[] = []): Record<string, unknown> {
  if (!names.length) return {};
  if (model.client !== "omp") throw new Error("Brief mcp requires an omp worker.");
  if (names.some(name => typeof name !== "string" || !name.trim()) || new Set(names).size !== names.length) throw new Error("Invalid or duplicate brief mcp names.");
  const configs = discoverMcp(project, names);
  for (const name of names) if (!Object.hasOwn(configs, name)) throw new Error(`Unknown brief mcp server: ${name}`);
  return configs;
}


function discoverMcp(project: string, names?: string[]): Record<string, unknown> {
  const installation = dirname(dirname(realpathSync(nativeCommand("omp"))));
  const discovery = join(installation, "src/discovery/index.ts");
  const settings = join(installation, "src/config/settings.ts");
  const loader = join(installation, "src/mcp/config.ts");
  const code = `
    try {
      const d = await import(${JSON.stringify(discovery)});
      const {Settings} = await import(${JSON.stringify(settings)});
      const {loadAllMCPConfigs} = await import(${JSON.stringify(loader)});
      const settings = await Settings.loadReadOnly({cwd: ${JSON.stringify(project)}});
      const release = d.initializeWithSettings(settings);
      try {
        const {configs} = await loadAllMCPConfigs(${JSON.stringify(project)});
        const names = ${JSON.stringify(names)};
        process.stdout.write(JSON.stringify(${names === undefined ? "Object.fromEntries(Object.keys(configs).map(name => [name, null]))" : "Object.fromEntries(names.filter(name => Object.hasOwn(configs, name)).map(name => [name, configs[name]]))"}));
      } finally { release(); }
    } catch { process.exit(1); }
  `;
  const result = Bun.spawnSync([process.execPath, "--eval", code], { cwd: project, env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  if (result.exitCode !== 0) throw new Error("Cannot read OMP MCP discovery; requires installed OMP 18.10.1 sources.");
  let configs: Record<string, unknown>;
  try { configs = JSON.parse(result.stdout.toString()); }
  catch { throw new Error("Invalid OMP MCP discovery result."); }
  return configs;
}

const thinking = (model: Model, schema?: object) => model.thinking ?? (schema ? "medium" : "low");

// Native Claude sends --json-schema as a tool input_schema; the API rejects anyOf/oneOf/allOf at its root (T354, sciezka-faza1).
// Root branches merge into one object of optional fields; the controller still validates the shape.
const native = (schema: { anyOf?: { properties?: object }[] }) => schema.anyOf ? { type: "object", properties: Object.assign({}, ...schema.anyOf.map((branch) => branch.properties)) } : schema;

export function agentArgs(model: Model, promptPath: string, instructions: string, writable = false, schema?: object, tools: StageTools = "default", additionalTools?: string[]): string[] {
  validateStageModel(model, writable ? "worker" : "read-only", false, writable);
  if (model.client === "omp") {
    // User retry.fallbackChains otherwise replaces the selected model before the prompt.
    const args = ["--print", "--mode", "json", "--model", model.model, "--thinking", thinking(model, schema), "--no-title", "--config", join(import.meta.dir, "omp-no-model-fallback.yml"), ...stageToolArgs(model, writable, tools, additionalTools)];
    if (model.prewalkInto) args.push("--prewalk", "--prewalk-into", model.prewalkInto);
    else args.push("--no-prewalk");
    if (writable) args.push("--auto-approve");
    // OMP truncates @file at 50 KiB; constrained roles cannot recover the missing schema tail.
    if (tools !== "none" && (writable || Buffer.byteLength(instructions) <= 50 * 1024)) args.push("--", "@" + promptPath);
    return args;
  }
  if (model.client === "agy") return agyArgs(model, schema, tools);
  // --tools filters built-ins only; configured MCP servers could expose a shell. "" disables the built-in set.
  // Installed Claude refuses bypassPermissions unless the process was launched with --dangerously-skip-permissions.
  const args = ["--print", "--model", model.model, "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}", ...stageToolArgs(model, writable, tools, additionalTools)];
  if (writable) args.push("--permission-mode", "bypassPermissions", "--dangerously-skip-permissions");
  if (schema) args.push("--output-format", "json", "--json-schema", JSON.stringify(native(schema)));
  args.push("--", instructions);
  return args;
}

// agy (2026-12-05): read-only roles only. Session settings (never saved) deny every action but reading; a deny rule wins over the
// player's allow rules and holds in every mode (checked on agy 1.5.24: command, write_file and curl were refused, read passed).
// The prompt goes through stdin as one stream-json message: --print takes the prompt as its own value and Linux caps one argv string at 128 KiB.
// useG1Credits false: no paid AI credits after the plan quota runs out.
function agyArgs(model: Model, schema: object | undefined, tools: StageTools): string[] {
  if (tools !== "default" && tools !== "none") throw new Error("Unknown tool mode; queen planning has no read fallback.");
  const deny = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)", ...(tools === "none" ? ["read_file(*)"] : [])];
  const settings = { toolPermission: "request-review", useG1Credits: false, disableSlashCommands: true, permissions: { deny } };
  return ["--model", model.model, "--input-format", "stream-json", "--output-format", "stream-json", "--settings", JSON.stringify(settings), ...(schema ? ["--json-schema", JSON.stringify(native(schema))] : []), "--print="];
}
export const agyInput = (instructions: string) => JSON.stringify({ event: "user", message: { content: instructions } }) + "\n";

// Job root, not deliberation/N: clarify and resume append here instead of overwriting evidence.
export function callLogPath(directory: string): string {
  const normalized = directory.replace(/\/+$/, "");
  const round = normalized.match(/^(.*)\/deliberation\/(\d+)$/);
  return join(round?.[1] || normalized, "calls.jsonl");
}
function callRound(directory: string): number | undefined {
  const match = directory.replace(/\/+$/, "").match(/\/deliberation\/(\d+)$/);
  return match ? Number(match[1]) : undefined;
}
function noteCall(directory: string, event: Record<string, unknown>) {
  try {
    const round = callRound(directory);
    appendFileSync(callLogPath(directory), JSON.stringify(round === undefined ? event : { ...event, round }) + "\n");
  } catch {
    return;
  }
  writeMap(dirname(callLogPath(directory)));
}


// Worker report buttons (omp-report-tools.ts): only omp workers on a writable turn in the worker or docs role.
// Not maps (same writable turn, different contract), not the -report turn (writable false), not read-only or tool-less roles, not claude.
// The button names stay out of --tools: every omp session adds registered extension tools to the active set itself, and an unknown
// name in --tools exits the process, which a failed extension load would turn into a dead worker instead of the JSON fallback.
export const reportToolsExtension = join(import.meta.dir, "omp-report-tools.ts");
// T486: the same turn gets the check guard, which blocks a second full run of a brief check command in one call.
export const checkGuardExtension = join(import.meta.dir, "omp-check-guard.ts");
export const reportOutcomeEnv = "CAISSA_REPORT_OUTCOME_PATH";
export const usesReportTools = (model: Model, writable: boolean, role?: string) => model.client === "omp" && writable && (role === "worker" || role === "docs");
export const reportOutcomePath = (directory: string, label: string) => join(directory, "evidence", `${label}.outcome.json`);
// Labels of one call and its retries, latest first: a timeout continuation, a transport retry, the declared fallback, the call without prewalk, the call itself.
export const retryLabels = (label: string) => [`${label}-timeout`, `${label}-transport`, `${label}-fallback`, `${label}-noprewalk`, label];
// A writable call's transport retry is the last result for its base label.
export function readReportOutcome(directory: string, label: string): unknown {
  for (const name of retryLabels(label)) {
    try { return JSON.parse(readFileSync(reportOutcomePath(directory, name), "utf8")); }
    catch { continue; }
  }
}

export function transportFailure(directory: string, label: string, model: Model, error: unknown): string | undefined {
  if (!(error instanceof Error) || !/ client exited \d+(?::|;)/i.test(error.message)) return;
  let stderr = "", raw = "";
  try { stderr = readFileSync(join(directory, "evidence", `${label}.stderr`), "utf8"); } catch { /* missing stderr is not evidence */ }
  if (model.client === "omp") {
    try { raw = readFileSync(join(directory, "evidence", `${label}.stdout`), "utf8"); } catch { /* missing stdout is not evidence */ }
    let finalError = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith('{"type":"message_end"') && !line.startsWith('{"type":"auto_retry_end"')) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "auto_retry_end" && event.success === false) finalError = String(event.finalError ?? "");
        else if (event.message?.role === "assistant" && event.message.stopReason === "error") finalError = `${event.message.errorStatus ?? ""} ${event.message.errorMessage ?? ""}`;
      } catch { continue; }
    }
    raw = finalError;
  }
  // Tylko szczegół błędu klienta: stały tekst Caissy w komunikacie (jak „usage limit” w statusie) nie może wyłączyć ponowienia.
  else raw = / client exited \d+: ([\s\S]*); see evidence/i.exec(error.message)?.[1] ?? "";
  if (/timeout after|no api key|(?:\b429\b|usage limit|rate[ _-]?limit)/i.test(`${raw}\n${stderr}`)) return;
  // Q6: stderr modeli to szum (49/49 na kopii Maca: ostrzeżenie MCP „HTTP 401”); liczy się tylko, gdy klient nie podał błędu.
  const signal = raw.trim() || (stderr.split("\n").filter((line) => line.trim() && !/^Warning: MCP server/.test(line) && !/^\s+at /.test(line)).at(-1) ?? "");
  if (/(?:^|API Error:?|status:?|HTTP)\s*4\d\d\b/i.test(signal)) return;
  return transient.exec(signal)?.[0];
}

// Numer statusu nie po dwukropku ani przed „:cyfra”/„.cyfra”: „x.ts:503:12” to linia kodu, „[503.22ms]” to czas, nie 503.
const transient = /(?:The socket connection was closed unexpectedly|Anthropic stream stalled|stream stall|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|Unable to connect|overloaded|service unavailable|bad gateway|internal server error|(?<![\d:.])\b(?:500|502|503|504|529)\b(?![.:]\d))[^;\r\n]*/i;

// planowanie-prostsze (client-app, 2026-11-10): getaddrinfo ENOTFOUND api.x.ai zatrzymał job, choć omp ponawiał już ~55 s;
// przerwa dłuższa niż minuta potrzebuje minut, nie natychmiastowego ponowienia (Q6, kłobuk: 60 s podwajane, 5 prób).
// CAISSA_TRANSPORT_RETRY_MS (ms po przecinku) tylko dla testów: kontroler w teście to osobny proces.
export function transportRetryMs(): number[] {
  const list = (process.env.CAISSA_TRANSPORT_RETRY_MS ?? "").split(",").filter(Boolean).map(Number);
  return list.length && list.every((ms) => Number.isFinite(ms) && ms >= 0) ? list : [60_000, 120_000, 240_000, 480_000, 960_000];
}

// A signal already aborted never fires its abort event; runProcess guards the same way.
function pause(ms: number, signal: AbortSignal | undefined, k: number, n: number): Promise<void> {
  const stopped = () => new Error(`timeout or cancellation: ${String(signal?.reason)} (w przerwie przed ponowieniem ${k}/${n})`);
  if (signal?.aborted) return Promise.reject(stopped());
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(stopped()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type InvokeOptions = {
  directory: string; label: string; model: Model; role?: string; instructions: string; cwd: string; writable?: boolean; schema?: object; tools?: StageTools; onStart?: (pid: number) => void; timeoutMs?: number; signal?: AbortSignal;
  env?: NodeJS.ProcessEnv; onUsage?: (usage: Usage) => void; additionalTools?: string[]; skills?: string[]; mcp?: string[]; workerProject?: string; onWarning?: (warning: string) => void;
};

// profile-photos (client-app, 2026-10-28): z.ai answered 429 "Usage limit reached for 5 hour" (code 1308) and the job waited for the king.
// A declared fallback takes the same call at the same attempt; without one the job blocks with reason rate-limit and the reset time.
// T489 (client-app, 2026-12-04): the prewalk target (GLM Flash) hit its 5-hour limit and blocked a Sonnet worker until the reset;
// a limit of the prewalk target first retries the same main model without prewalk, which the approved roster already holds.
export async function invokeAgent(options: InvokeOptions): Promise<string> {
  // Only this call's result may be read afterwards: no file from an earlier call under this label or its retries survives.
  if (usesReportTools(options.model, options.writable ?? false, options.role)) {
    for (const name of retryLabels(options.label)) rmSync(reportOutcomePath(options.directory, name), { force: true });
  }
  const limitRecovery = options.writable ? "\n\nRecovery: the previous model hit its usage limit mid-task. Inspect existing local commits and uncommitted work first, preserve useful WIP and finish this same assignment.\n" : "";
  let label = options.label, model = options.model, error: unknown;
  try { return await invokeOnce(options); }
  catch (first) { error = first; }
  if (error instanceof PrewalkLimit) {
    model = { ...model, prewalkInto: undefined };
    label = `${options.label}-noprewalk`;
    options.onWarning?.(`${error.message.slice("rate-limit: ".length).split("; see ")[0]}; ponowione na ${model.client}/${model.model} bez prewalk, bez zmiany attempt`);
    // The limited call may have pressed a button before it died; the retry's answer is the one that counts.
    rmSync(reportOutcomePath(options.directory, options.label), { force: true });
    try { return await invokeOnce({ ...options, label, model, instructions: options.instructions + limitRecovery }); }
    catch (next) { error = next; }
  }
  const fallback = options.model.fallback;
  if (fallback && error instanceof Error && error.message.startsWith("rate-limit:")) {
    options.onWarning?.(`${error.message.slice("rate-limit: ".length).split("; see ")[0]}; ponowione na zapasowym ${fallback.client}/${fallback.model} bez zmiany attempt`);
    rmSync(reportOutcomePath(options.directory, label), { force: true });
    return invokeOnce({ ...options, label: `${options.label}-fallback`, model: fallback, instructions: options.instructions + limitRecovery });
  }
  // T486 (client-app, 2026-12-02..04): three worker timeouts each waited for the king's resume, which only restarts the same
  // assignment on its WIP. A writable worker or docs call does that once itself: same model and limit, label -timeout; a second timeout blocks as before.
  if (options.writable && (options.role === "worker" || options.role === "docs") && error instanceof Error && error.message.startsWith("timeout after ")) {
    const minutes = Math.round(timeoutMs(options.timeoutMs ?? options.model.timeoutMs, defaultTimeouts.agentMs) / 60_000);
    options.onWarning?.(`${options.role} ${label}: limit czasu ${minutes} min; jedno wznowienie tego samego modelu ${model.client}/${model.model} z zachowanym WIP, bez zmiany attempt`);
    // The timed-out call may have pressed a button before it hung; the continuation's answer is the one that counts.
    rmSync(reportOutcomePath(options.directory, label), { force: true });
    return invokeOnce({ ...options, label: `${options.label}-timeout`, model, instructions: options.instructions + `\n\nRecovery: the previous call of this assignment hit its time limit (${minutes} min) and was stopped. Inspect existing local commits and uncommitted work first, preserve useful WIP and finish this same assignment in this call. Do not rerun full checks: the controller runs them after the round.\n` });
  }
  const recovery = options.writable ? "\n\nRecovery: the previous model call failed due to a transport error mid-task. Inspect existing local commits and uncommitted work first, preserve useful WIP and finish this same assignment.\n" : "";
  const delays = transportRetryMs(), retry = `${options.label}-transport`;
  let last = error;
  for (const [index, ms] of delays.entries()) {
    // Every retry reuses one label: the report, cleanup and readers see a single -transport result.
    const transport = transportFailure(options.directory, index ? retry : label, model, last);
    if (!transport) throw last;
    const wait = ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
    options.onWarning?.(`${options.role ?? "model"} ${label}: ${transport}; ponowienie ${index + 1}/${delays.length} tego samego modelu ${model.client}/${model.model} za ${wait}, bez zmiany attempt`);
    await pause(ms, options.signal, index + 1, delays.length);
    // The failed call may have pressed a report button before the transport dropped.
    rmSync(reportOutcomePath(options.directory, label), { force: true });
    rmSync(reportOutcomePath(options.directory, retry), { force: true });
    try { return await invokeOnce({ ...options, label: retry, model, instructions: options.instructions + recovery }); }
    catch (next) { last = next; }
  }
  if (last instanceof Error && transportFailure(options.directory, retry, model, last)) throw new Error(`${last.message}; ${delays.length} ponowień transportu wyczerpanych`);
  throw last;
}

// Only the client's own final error and stderr: the event stream also carries file contents a worker read ("the rate limit" in a plan).
// omp names the provider and model of that error: with prewalk it may be the prewalk target, not the main model.
function rateLimit(model: Model, raw: string, stderr: string): { reset?: string; selector?: string } | undefined {
  let error = "", selector: string | undefined;
  if (model.client === "omp") {
    for (const line of raw.split("\n")) {
      if (!line.startsWith('{"type":"message_end"') && !line.startsWith('{"type":"auto_retry_end"')) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "auto_retry_end" && event.success === false) { error = String(event.finalError ?? ""); selector = undefined; }
        else if (event.message?.role === "assistant" && event.message.stopReason === "error") {
          error = `${event.message.errorStatus ?? ""} ${event.message.errorMessage ?? ""}`;
          selector = typeof event.message.provider === "string" && typeof event.message.model === "string" ? `${event.message.provider}/${event.message.model}` : undefined;
        }
      } catch { continue; }
    }
  } else if (model.client === "agy") {
    const result = agyResult(raw);
    error = result ? String(result.error ?? "") : raw.slice(-4000);
  } else {
    try {
      const result = JSON.parse(raw.trim());
      error = [result?.api_error, result?.result].filter((value) => typeof value === "string").join(" ");
    } catch { error = raw.slice(-4000); }
  }
  const text = `${error}\n${stderr.slice(-4000)}`;
  if (!/\b429\b|usage limit|rate[ _-]?limit/i.test(text)) return;
  const after = /retry-after-ms=(\d+)/.exec(text)?.[1], epoch = /limit reached\|(\d{10})\b/i.exec(text)?.[1];
  const reset = after ? new Date(Date.now() + Number(after)).toISOString() : epoch ? new Date(Number(epoch) * 1000).toISOString() : /resets? at ([0-9][0-9:\- T]+[0-9])/i.exec(text)?.[1];
  return { ...(reset ? { reset } : {}), ...(selector ? { selector } : {}) };
}

// Still a "rate-limit:" error for every reader; only invokeAgent tells it apart to retry without prewalk.
class PrewalkLimit extends Error {}

async function invokeOnce(options: InvokeOptions): Promise<string> {
  const { directory, label, model, role, cwd, writable = false, schema } = options;
  const reportTools = usesReportTools(model, writable, role);
  const tools = options.tools ?? "default";
  const instructions = options.instructions;
  const promptPath = join(directory, "evidence", `${label}.prompt.md`);
  const outPath = join(directory, "evidence", `${label}.stdout`);
  const errPath = join(directory, "evidence", `${label}.stderr`);
  const exitPath = join(directory, "evidence", `${label}.exit.json`);
  let usage = emptyUsage();
  let pid: number | undefined, exit: number | undefined, problem: string | undefined;
  let argv: string[] = [model.client];
  const callId = randomUUID();
  let launched = false;
  let workerConfig: string | undefined;
  let mcpDirectory: string | undefined;
  const startedAt = performance.now();
  const readOutput = () => {
    try { return readFileSync(outPath, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return ""; }
  };
  try {
    writeFileSync(promptPath, instructions);
    const args = agentArgs(model, promptPath, instructions, writable, schema, tools, options.additionalTools);
    if (writable) {
      // Resolve the same player's resources at preflight and startup, including
      // project-local configuration ignored by Git and absent from task worktrees.
      const project = options.workerProject ?? cwd;
      const skills = workerSkillSettings(model, project, options.skills);
      const servers = workerMcpConfigs(model, project, options.mcp);
      if (model.client === "omp") {
        const herdrExtension = join(homedir(), ".omp/agent/extensions/herdr-omp-agent-state.ts");
        // Both routes load the same files: `extensions` in the temporary config, and explicit roots when MCP replaces discovery.
        const extensions = [herdrExtension, ...(reportTools ? [reportToolsExtension, checkGuardExtension] : [])];
        let disabledProviders: string[] | undefined;
        if (options.mcp?.length) {
          mcpDirectory = mkdtempSync(join(directory, "worker-mcp-"));
          writeFileSync(join(mcpDirectory, ".mcp.json"), JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
          const base = Bun.YAML.parse(readFileSync(join(import.meta.dir, "omp-worker.yml"), "utf8")) as { disabledProviders: string[] };
          disabledProviders = base.disabledProviders.filter(provider => provider !== "omp-plugins");
          // Explicit roots keep installed/configured packages out; Herdr still loads.
          args.splice(args.indexOf("--tools"), 0, "--no-extensions", ...extensions.flatMap(extension => ["--extension", extension]), "--extension", mcpDirectory);
        }
        workerConfig = join(directory, `${label}.worker.yml`);
        writeFileSync(workerConfig, JSON.stringify({
          skills,
          extensions,
          disabledExtensions: [],
          ...(disabledProviders ? { disabledProviders } : {}),
          ...(options.additionalTools?.includes("browser") ? { browser: { enabled: true } } : {}),
        }), { mode: 0o600 });
        args.splice(args.indexOf("--tools"), 0, "--config", workerConfig);
      }
    }
    argv = [model.client, ...args];
    const command = nativeCommand(model.client);
    argv[0] = command;
    const stdin = model.client === "agy" ? agyInput(instructions) : model.client === "omp" && (tools === "none" || (!writable && Buffer.byteLength(instructions) > 50 * 1024)) ? instructions : undefined;
    console.log(`CAISSA ${label}: ${model.client}/${model.model}`);
    try {
      const result = await runProcess({
        argv, cwd, env: reportTools ? { ...(options.env ?? process.env), [reportOutcomeEnv]: reportOutcomePath(directory, label) } : options.env, stdout: outPath, stderr: errPath, ...(stdin === undefined ? {} : { stdin }),
        timeoutMs: timeoutMs(options.timeoutMs ?? model.timeoutMs, defaultTimeouts.agentMs), signal: options.signal,
        onStart: (started) => {
          pid = started;
          launched = true;
          noteCall(directory, { event: "start", id: callId, at: new Date().toISOString(), label, role, client: model.client, model: model.model, ...(model.client === "omp" ? { thinking: thinking(model, schema) } : {}), prewalkInto: model.prewalkInto, pid: started });
          options.onStart?.(started);
        },
      });
      exit = result.exit;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      usage = extractUsage(model, readOutput());
      throw error;
    }
    const raw = readOutput();
    const envelope = model.client === "omp" ? ompEnvelope(raw) : undefined;
    usage = envelope?.events ? envelope.usage : extractUsage(model, raw);
    let report = raw;
    if (exit === 0 && envelope?.events && envelope.text !== undefined) {
      report = envelope.text.endsWith("\n") ? envelope.text : `${envelope.text}\n`;
    }
    const agy = model.client === "agy" ? agyResult(raw) : undefined;
    if (model.client === "agy") {
      // A turn that ended early (error, timeout) still exits 0 on some agy versions; only SUCCESS carries a whole answer.
      if (exit === 0 && agy?.status !== "SUCCESS") exit = 3;
      const structured = agy?.structured_output;
      report = structured !== undefined && structured !== null ? JSON.stringify(structured) : typeof agy?.response === "string" ? agy.response : "";
    }
    const output = report.trim();
    if (exit !== 0) {
      const limited = rateLimit(model, raw, (() => { try { return readFileSync(errPath, "utf8"); } catch { return ""; } })());
      if (limited) {
        const prewalk = model.prewalkInto !== undefined && limited.selector === model.prewalkInto;
        const message = `rate-limit: ${label} ${model.client}/${prewalk ? `${model.prewalkInto} (prewalk)` : model.model} trafił w limit modelu${limited.reset ? `; reset ${limited.reset}` : ""}; see evidence/${label}.stdout and .stderr.`;
        throw prewalk ? new PrewalkLimit(message) : new Error(message);
      }
      let detail = "";
      if (model.client === "agy") detail = typeof agy?.error === "string" ? agy.error.slice(0, 1200) : agy ? "" : "agy returned no result event.";
      if (model.client === "claude" && schema && output) {
        try {
          const result = JSON.parse(output) as { api_error?: unknown; result?: unknown } | null;
          detail = [result?.api_error, result?.result].filter((value): value is string => typeof value === "string").join(": ").slice(0, 1200);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          detail = "The native client returned malformed JSON.";
        }
      }
      throw new Error(`${label} client exited ${exit}${detail ? `: ${detail}` : ""}; see evidence/${label}.stdout and .stderr. Automatic retry only after a recognized transport failure (same model) or on the declared fallback.`);
    }
    if (!output) throw new Error(`${label} returned no report; see evidence/${label}.stderr.`);
    return output;
  } catch (error) {
    if (!problem) problem = error instanceof Error ? error.message : String(error);
    throw error instanceof Error ? error : new Error(problem ?? String(error));
  } finally {
    if (workerConfig) rmSync(workerConfig, { force: true });
    if (mcpDirectory) rmSync(mcpDirectory, { recursive: true, force: true });
    // Normal end, timeout and abort alike: a server the model started may have left its group.
    const { killed: reaped, problem: unreaped } = launched ? reapOrphans(cwd) : { killed: [] };
    if (reaped.length) options.onWarning?.(`dobito ${reaped.length} procesów po ${label} (cwd w ${cwd}): ${reaped.join(", ")}`);
    if (unreaped) options.onWarning?.(`nie sprawdzono procesów-sierot po ${label} (cwd w ${cwd}): ${unreaped}`);
    if (launched) noteCall(directory, { event: "end", id: callId, at: new Date().toISOString(), label, role, client: model.client, model: model.model, exit, durationMs: Math.max(0, Math.round(performance.now() - startedAt)), problem, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd, ...(reaped.length ? { reaped } : {}) });
    writeFileSync(exitPath, JSON.stringify({ client: model.client, model: model.model, ...(model.prewalkInto ? { prewalkInto: model.prewalkInto } : {}), family: modelFamily(model), argv, durationMs: Math.max(0, Math.round(performance.now() - startedAt)), pid, exit, problem, finishedAt: new Date().toISOString() }, null, 2));
    options.onUsage?.(usage);
  }
}

function balancedObject(text: string, start: number): string | undefined {
  if (text[start] !== "{") return;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      if (escape) escape = false;
      else if (char === "\\") escape = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") { inString = true; continue; }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return;
}
function lastJSONObject(text: string): unknown {
  let last: unknown;
  let found = false;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "{") continue;
    const slice = balancedObject(text, index);
    if (!slice) continue;
    try {
      const value = JSON.parse(slice);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) { last = value; found = true; }
    } catch { /* a later brace may still be valid JSON */ }
    index += slice.length - 1;
  }
  return found ? last : undefined;
}
function unwrapClaude(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  if (record.is_error) throw new Error(`Claude client error: ${String(record.api_error ?? record.result ?? "unspecified failure").slice(0, 1200)}`);
  const envelope = record.type === "result" || "structured_output" in record || "is_error" in record;
  if (!envelope) return payload;
  if (record.structured_output != null) return record.structured_output;
  if (typeof record.result === "string") {
    const inner = lastJSONObject(record.result);
    if (inner !== undefined) return inner;
    try { return JSON.parse(record.result); } catch { throw new Error("Claude result did not contain a JSON object."); }
  }
  if ("result" in record) return record.result;
  return payload;
}
export function agentJSON(raw: string, model: Model): unknown {
  const payload = lastJSONObject(raw);
  if (payload === undefined) throw new Error("No JSON object in model output.");
  return model.client === "claude" ? unwrapClaude(payload) : payload;
}
