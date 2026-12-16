// omp extension: the worker ends its call with oddaj_gotowe or oddaj_blokade instead of a JSON answer.
// The controller (runtime.ts) sets CAISSA_REPORT_OUTCOME_PATH per call label; without it nothing is registered.
// omp 18.10.1 has no way for an extension tool to end a --print run (only the built-in `yield` is terminal),
// so the result goes to that file and the controller ignores any text the model adds afterwards.
import { linkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { capabilityMatches, covers } from "./shared.ts";

export const mapReminderEnv = "CAISSA_MAP_REMINDER";

type ContentPart = { type: string; text?: string };
type ToolResultEvent = { toolName?: string; toolCallId?: string; input?: Record<string, unknown>; content?: ContentPart[]; isError?: boolean };
type ToolResult = { content: { type: "text"; text: string }[]; details: Record<string, unknown>; isError?: boolean };
type Tool = { name: string; label: string; description: string; parameters: object; loadMode: "essential"; execute: (id: string, params: Record<string, unknown>) => ToolResult };
type Api = {
  registerTool: (tool: Tool) => void;
  on?: (event: "tool_result", handler: (event: ToolResultEvent) => unknown) => void;
};

// Shared with work.ts (validateWorkerOutcome): at most 5 notes of 240 characters, whitespace collapsed.
export function sanitizeMapOrLessonNotes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const notes = value.filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.replace(/\s+/g, " ").trim().slice(0, 240).trim()).filter(Boolean).slice(0, 5);
  return notes.length ? notes : undefined;
}

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text }], details: {}, ...(isError ? { isError } : {}) });

// Same constraints and wording as workerOutcomeSchema in work.ts; the parameters below are its fields.
const report = { type: "string", minLength: 1, description: "Final report: what changed, decisions, what was not verified, services left running. Keep it concise, up to about 1500 characters; details live in commits and files." };
const realRun = {
  type: "object", required: ["status", "details"],
  description: "Czy naprawdę uruchomiono zmienioną ścieżkę (program, komendę, stronę), nie tylko testy na stubach. Jedno zdanie co dokładnie; nie dotyczy np. treści bez kodu. Ślad wykonania umieść w report lub dowodach.",
  properties: { status: { type: "string", enum: ["tak", "nie", "nie dotyczy"] }, details: { type: "string", minLength: 1 } },
};
const selfCheck = {
  type: "array", minItems: 1, maxItems: 3, items: { type: "string", minLength: 1 },
  description: "1–3 kroki dla gracza: jak sprawdzić samemu. Prosty język, bez SHA, ID i technicznych ścieżek, chyba że niezbędne do komendy.",
};
const mapOrLessonNotes = {
  type: "array", maxItems: 5, items: { type: "string", minLength: 1 },
  description: "Opcjonalne 0–5 krótkich zdań (do 240 znaków): zmieniony kontrakt, architektura lub odkryta pułapka dla map albo zasad repo.",
};

function outcome(name: string, params: Record<string, unknown>): Record<string, unknown> | string {
  if (name === "oddaj_blokade") {
    if (![params.reason, params.report].every(value => typeof value === "string" && value.split(/\s+/u).filter(word => /\p{L}/u.test(word)).length >= 3)) return "Describe the blocker in a sentence in both reason and report (at least three words containing letters each). If oddaj_gotowe was rejected (e.g. invalid JSON), call oddaj_gotowe again with a shorter report instead of reporting a blocker.";
    return { status: "blocked", reason: params.reason, report: params.report };
  }
  if (!nonBlank(params.report)) return "report must be a non-blank string.";
  const run = params.realRun as Record<string, unknown> | null | undefined;
  if (!run || typeof run !== "object" || !["tak", "nie", "nie dotyczy"].includes(String(run.status)) || !nonBlank(run.details)) return "realRun needs status tak|nie|nie dotyczy and non-blank details.";
  const steps = params.selfCheck;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 3 || !steps.every(nonBlank)) return "selfCheck needs 1-3 non-blank steps.";
  const notes = sanitizeMapOrLessonNotes(params.mapOrLessonNotes);
  return {
    status: "ready", reason: null, report: params.report,
    realRun: { status: run.status, details: run.details }, selfCheck: steps,
    ...(notes ? { mapOrLessonNotes: notes } : {}),
  };
}

// Only tools that change files remind; a new read-only tool must not.
const writeTools = new Set(["edit", "write", "ast_edit", "apply_patch", "patch", "multi_edit", "create", "delete", "move", "mv"]);

// Worker cwd is its worktree; on macOS /var, /tmp and /etc are links into /private, and a tool may report either form.
const canonical = (path: string) => path.replace(/\\/g, "/").replace(/^\/private(?=\/(?:var|tmp|etc)\/)/, "").replace(/\/+$/, "");
function relativeToCwd(raw: string): string {
  let path = canonical(raw.trim());
  let real = process.cwd();
  try { real = realpathSync(real); } catch { /* cwd gone: compare as given */ }
  for (const base of new Set([canonical(process.cwd()), canonical(real)])) {
    if (path === base) return "";
    if (path.startsWith(base + "/")) { path = path.slice(base.length + 1); break; }
  }
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

// CAISSA_MAP_REMINDER: {outputs, capabilities: patterns}; the older [pattern, id] pairs are still read.
function parseMapReminder(raw: string | undefined): { outputs: string[]; capabilities: string[] } | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? ""); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const outputs = list(record.outputs).filter(nonBlank).map(relativeToCwd).filter(Boolean);
  const capabilities = list(record.capabilities).map((row) => (Array.isArray(row) ? row[0] : row)).filter(nonBlank).map((pattern) => pattern.trim());
  return outputs.length || capabilities.length ? { outputs, capabilities } : undefined;
}

export default function (pi: Api) {
  if (typeof pi.on === "function") {
    const reminder = parseMapReminder(process.env[mapReminderEnv]);
    if (reminder) {
      let reminded = false;
      pi.on("tool_result", (event) => {
        if (reminded || event.isError || !writeTools.has(String(event.toolName ?? "").toLowerCase())) return;
        const rawPath = [event.input?.path, event.input?.file_path].find(nonBlank);
        const rel = rawPath ? relativeToCwd(rawPath) : "";
        if (!rel) return;
        const outsideOutputs = reminder.outputs.length > 0 && !reminder.outputs.some((output) => covers(output, rel));
        const unmapped = reminder.capabilities.length > 0 && !reminder.capabilities.some((pattern) => capabilityMatches(pattern, rel));
        if (!outsideOutputs && !unmapped) return;
        reminded = true;
        return {
          content: [
            ...(event.content ?? []),
            {
              type: "text",
              text: "\n[Caissa hook] Zmieniłeś plik spoza głównych outputs lub bez wpisu w capabilities.tsv (" + rel + "). Jeśli zmienił się kontrakt, architektura albo odkryłeś pułapkę, dopisz 1 krótkie zdanie w `mapOrLessonNotes` przy wywołaniu `oddaj_gotowe`.",
            },
          ],
        };
      });
    }
  }

  const path = process.env.CAISSA_REPORT_OUTCOME_PATH;
  if (!path) return;
  let pressed = false;
  const register = (name: string, label: string, description: string, properties: Record<string, object>, required: string[] = Object.keys(properties)) => pi.registerTool({
    name, label, description, loadMode: "essential",
    parameters: { type: "object", required, properties },
    execute(_id, params) {
      // Validate first, then write once: a rejected call leaves the file absent so the next press can succeed.
      if (pressed) return reply("Already reported; the first report stands. Do not call any more tools and do not write more text.", true);
      const value = outcome(name, params);
      if (typeof value === "string") return reply(`Not recorded: ${value}${name === "oddaj_blokade" ? "" : ` Call ${name} again with corrected arguments.`}`, true);
      // link() refuses to replace an existing file, so a second process or press cannot overwrite the first result.
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
        linkSync(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") { pressed = true; return reply("Already reported; the first report stands. Do not call any more tools and do not write more text.", true); }
        return reply(`Not recorded: ${error instanceof Error ? error.message : String(error)}`, true);
      } finally { rmSync(temporary, { force: true }); }
      pressed = true;
      return reply("Report recorded. The work is finished: do not call any more tools and do not write more text.");
    },
  });
  register(
    "oddaj_gotowe", "Report ready",
    "Finish the assignment as ready, as your last action after commits and checks. Use one oddaj_* call per message. If oddaj_gotowe is rejected, correct its arguments and call it again; a blocker is not a fallback.",
    { report, realRun, selfCheck, mapOrLessonNotes },
    ["report", "realRun", "selfCheck"],
  );
  register("oddaj_blokade", "Report blocked", "Finish the assignment as blocked only for a blocker you cannot resolve (product decision, result scope, secrets or permissions, irreversible step). Use one oddaj_* call per message. If oddaj_gotowe is rejected, correct its arguments and call it again; a blocker is not a fallback.", {
    report, reason: { type: "string", minLength: 1, description: "Why the work cannot continue and what is missing." },
  });
}
