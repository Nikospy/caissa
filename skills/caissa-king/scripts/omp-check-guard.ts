// omp extension: within one worker call each full brief check command runs at most once; a repeat is blocked with the tail of the first run.
// T486 (client-app, 2026-12-02..04): workers ran the full lint (~7 min, 4.2 GB) and test:db several times and the race test 15 times
// despite the "at most once" section of their prompt; three 50-minute timeouts stopped the job. The controller runs every check after the round anyway.
// The controller (delivery.ts) puts the brief checks in CAISSA_WORKER_CHECKS; without it nothing is registered. Loaded beside omp-report-tools.ts.
import { checkCommands, sameRun, simpleCommands } from "./check-commands.ts";

export const checkGuardEnv = "CAISSA_WORKER_CHECKS";
// The measurement (fullCheckRuns) skips calls whose result carries this marker: a blocked call ran nothing.
export const checkGuardMarker = "Caissa check guard:";
export const repeatNudgeMarker = "[Caissa wskazówka]";
const repeatNudgeText = `\n${repeatNudgeMarker} Ta sama padająca komenda bash powtórzyła się 3× w ostatnich wywołaniach. Zmień podejście zamiast powtarzać albo oddaj blokadę, jeśli problem jest poza zakresem.`;
const repeatWindowSize = 6;
const repeatFailureThreshold = 3;

type Text = { type: string; text?: string };
type Event = { toolName: string; toolCallId: string; input?: Record<string, unknown>; content?: Text[]; isError?: boolean };
type Api = { on: (event: "tool_call" | "tool_result", handler: (event: Event) => unknown) => void };

const cancelledResult = (text: string) => /Command timed out|\[Command cancelled\]|Command aborted/.test(text);
// omp appends the exit notice as the last line; an "exit code 1" quoted inside a successful run's log is not a failure.
const failedResult = (event: Event, text: string) => event.isError === true ||
  /(?:exit code[:\s]+|exited with code\s+)[1-9]\d*/i.test(text.trimEnd().split("\n").slice(-2).join("\n"));

export default function (pi: Api) {
  let checks: unknown;
  try { checks = JSON.parse(process.env[checkGuardEnv] ?? ""); } catch { return; }
  if (!Array.isArray(checks)) return;
  const commands = checks.flatMap((check) => check && typeof check.name === "string" && Array.isArray(check.argv) && check.argv.every((word: unknown) => typeof word === "string")
    ? checkCommands(check).map((command) => ({ check: check.name as string, command })) : []);
  if (!commands.length) return;
  const finished = new Map<string, string>(); // check command → tail of its first full run in this call
  const running = new Map<string, string[]>(); // tool call → full check commands it runs
  const pendingBash = new Map<string, string>(); // tool call → normalized bash command
  const repeatHistory: { command: string; failed: boolean }[] = [];
  const nudged = new Set<string>();
  const fullRuns = (line: string) => [...new Set(simpleCommands(line).flatMap((run) => commands.filter((entry) => sameRun(run, entry.command)).map((entry) => entry.command)))];
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" || typeof event.input?.command !== "string") return;
    const runs = fullRuns(event.input.command);
    const repeats = runs.filter((command) => finished.has(command));
    if (repeats.length) {
      const named = repeats.map((command) => `\`${command}\` (check ${commands.find((entry) => entry.command === command)!.check})`).join(", ");
      return {
        block: true,
        reason: `${checkGuardMarker} ${named} already ran in full in this call; a full check command runs at most once per worker call and the controller runs every brief check after your round. ` +
          `Run a targeted test instead (file, scenario, filter), or report. Tail of the first run:\n${repeats.map((command) => `$ ${command}\n${finished.get(command)}`).join("\n")}`,
      };
    }
    if (runs.length) running.set(event.toolCallId, runs);
    const normalized = event.input.command.trim().replace(/\s+/g, " ");
    if (normalized) pendingBash.set(event.toolCallId, normalized);
  });
  pi.on("tool_result", (event) => {
    const text = (event.content ?? []).map((part) => part.text ?? "").join("\n");
    const cancelled = cancelledResult(text);
    const runs = running.get(event.toolCallId);
    if (runs) {
      running.delete(event.toolCallId);
      // A run cut short by the bash tool's own deadline or a cancel gave no result, so it does not use up the one full run.
      if (!cancelled) {
        const tail = text.trimEnd().split("\n").slice(-20).join("\n") || "(no output)";
        for (const command of runs) if (!finished.has(command)) finished.set(command, tail);
      }
    }
    const command = pendingBash.get(event.toolCallId);
    if (!command) return;
    pendingBash.delete(event.toolCallId);
    if (cancelled || text.includes(checkGuardMarker)) return;
    const failed = failedResult(event, text);
    repeatHistory.push({ command, failed });
    if (repeatHistory.length > repeatWindowSize) repeatHistory.shift();
    if (!failed || nudged.has(command)) return;
    const failedCount = repeatHistory.filter((entry) => entry.failed && entry.command === command).length;
    if (failedCount >= repeatFailureThreshold) {
      nudged.add(command);
      return { content: [...(event.content ?? []), { type: "text", text: repeatNudgeText }] };
    }
  });
}
