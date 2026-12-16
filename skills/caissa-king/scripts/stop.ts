import { existsSync, readdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { closePane, sameServer, type Controller } from "./runtime.ts";
import { killProcess as kill, reapOrphans } from "./recovery.ts";
import { recordLedger } from "./ledger.ts";
import { saveJSON } from "./shared.ts";
import { writeMap } from "./mapa.ts";

// Journals are the ownership record for detached models, setup and checks.
function groups(directory: string): { live: number[]; stopped: Set<number>; starts: Map<number, string | undefined> } {
  const pids = new Set<number>(), stopped = new Set<number>();
  const starts = new Map<number, string | undefined>(); // two journals of one PID that disagree give no start (shoot as before)
  const visit = (path: string) => {
    if (!existsSync(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(".process.json")) {
        const state = JSON.parse(readFileSync(file, "utf8"));
        if (Number.isSafeInteger(state.pid)) starts.set(state.pid, starts.has(state.pid) && starts.get(state.pid) !== state.start ? undefined : state.start);
        if (state.stopped) { if (Number.isSafeInteger(state.pid)) stopped.add(state.pid); continue; }
        if (state.host !== hostname()) throw new Error("Process belongs to another host; stop it there.");
        if (Number.isSafeInteger(state.pid) && state.pid > 1) pids.add(state.pid);
        else if (!state.stopped) throw new Error("Unknown spawn identity; inspect process evidence before stop.");
      }
    }
  };
  visit(join(directory, "evidence"));
  visit(join(directory, "deliberation"));
  return { live: [...pids], stopped, starts };
}

export async function stopJob(directory: string, signal?: string) {
  const path = join(directory, existsSync(join(directory, "run.json")) ? "run.json" : "deliberation.json");
  let run = JSON.parse(readFileSync(path, "utf8")) as Controller & {
    updatedAt: string; phase: string; resumePhase?: string; reason?: string; problem?: string; retryable?: boolean;
    work?: { jobs: { pid?: number; phase?: string }[] }; requiresDecision?: boolean; metrics?: { startedAt: string; totalMs: number };
    git?: { path: string }; warnings?: string[];
    spared?: string; // returned to the CLI only, never saved
  };
  if (run.host !== hostname() || (!signal && !sameServer(run))) throw new Error("Stop requires the original host and Herdr server.");
  if (signal && (run.phase === "complete" || (["needs-decision", "awaiting-go"].includes(run.phase) && run.closed))) return run;
  if (!signal && ((run.reason === "stopped" && run.closed) || (run.phase === "complete" && run.closed))) return run;
  // job.pid outlives its call: during a transport retry pause (up to 16 min, Q6) it names a finished group the system may reuse.
  const { live, stopped, starts } = groups(directory), spared = new Set<number>();
  const pids = new Set([...live, ...(run.work?.jobs.flatMap(job => job.pid && job.phase === "running" && !stopped.has(job.pid) ? [job.pid] : []) ?? [])]);
  if (!signal && run.controller) kill(run.controller, "SIGTERM", false, run.controllerStart, spared);
  for (const pid of pids) kill(pid, "SIGKILL", true, starts.get(pid), spared);
  if (!signal && run.controller) {
    await Bun.sleep(150);
    kill(run.controller, "SIGKILL", false, run.controllerStart, spared);
    // A controller handling TERM may have spawned during the first journal read.
    const again = groups(directory);
    for (const pid of again.live) kill(pid, "SIGKILL", true, again.starts.get(pid), spared);
    run = JSON.parse(readFileSync(path, "utf8"));
  }
  const sparedSentence = spared.size ? `Nie zabito PID ${[...spared].join(", ")}: pod tym numerem działa już inny proces, uruchomiony później niż proces joba.` : undefined;
  if (sparedSentence) (run.warnings ??= []).push(sparedSentence);
  // A model killed with its group may have left a detached server in the job's worktrees (S-29 profile-photos-2).
  const { killed: reaped, problem: unreaped } = run.git ? reapOrphans(dirname(run.git.path)) : { killed: [] };
  if (reaped.length) (run.warnings ??= []).push(`dobito ${reaped.length} procesów po stopie (cwd w ${dirname(run.git!.path)}): ${reaped.join(", ")}`);
  if (unreaped) (run.warnings ??= []).push(`nie sprawdzono procesów-sierot po stopie (cwd w ${dirname(run.git!.path)}): ${unreaped}`);
  if (run.phase !== "complete") {
    if (run.phase !== "blocked") run.resumePhase = run.phase;
    run.phase = "blocked";
    run.problem = signal ? `Kontroler zatrzymany przez ${signal}.` : "zatrzymane przez gracza";
    run.reason = signal ? "failure" : "stopped";
    run.retryable = false;
    run.requiresDecision ||= !signal;
    if (run.metrics) run.metrics.totalMs = Date.now() - Date.parse(run.metrics.startedAt);
  }
  if (!signal) run.token = randomUUID(); // A queued submission cannot revive an abandoned ID.
  // Save before closing the terminal; closing one's own pane may end this process.
  run.closed ||= !run.pane;
  const persist = () => { saveJSON(path, run); writeMap(directory); };
  persist();
  recordLedger(directory);
  try { if (run.pane) closePane(run, run.controller === process.pid, persist); }
  finally { persist(); }
  return { ...run, spared: sparedSentence };
}
