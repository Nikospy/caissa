import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import reportTools, { mapReminderEnv } from "./omp-report-tools.ts";
import { collectWorkerNotes, validateWorkerOutcome, workerOutcomeSchema, type WorkJob } from "./work.ts";
import { capabilityPatterns, hasWorkerMapNotes, lessonCandidatesSection, mapsTask } from "./maps.ts";
import { capabilityMatches } from "./shared.ts";
import { removedSourcesWarning, samePlannedFiles } from "./delivery.ts";

const roots: string[] = [];
const savedOutcomePath = process.env.CAISSA_REPORT_OUTCOME_PATH;
const savedReminder = process.env[mapReminderEnv];

afterEach(() => {
  if (savedOutcomePath === undefined) delete process.env.CAISSA_REPORT_OUTCOME_PATH;
  else process.env.CAISSA_REPORT_OUTCOME_PATH = savedOutcomePath;
  if (savedReminder === undefined) delete process.env[mapReminderEnv];
  else process.env[mapReminderEnv] = savedReminder;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix = "caissa-feedback-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

type RegisteredTool = {
  name: string;
  parameters: { required?: string[]; properties?: Record<string, unknown> };
  execute: (id: string, params: Record<string, unknown>) => { isError?: boolean; content: { type: string; text: string }[] };
};
type ToolResultHandler = (event: Record<string, unknown>) => { content?: { type: string; text?: string }[] } | undefined;

function loadExtension(opts: { outcomePath?: string; reminder?: string; withOn?: boolean }) {
  if (opts.outcomePath === undefined) delete process.env.CAISSA_REPORT_OUTCOME_PATH;
  else process.env.CAISSA_REPORT_OUTCOME_PATH = opts.outcomePath;
  if (opts.reminder === undefined) delete process.env[mapReminderEnv];
  else process.env[mapReminderEnv] = opts.reminder;

  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, ToolResultHandler>();
  const api = opts.withOn === false
    ? { registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool) }
    : {
        registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
        on: (event: string, handler: ToolResultHandler) => handlers.set(event, handler),
      };
  (reportTools as (pi: unknown) => void)(api);
  return { tools, handlers };
}

test("oddaj_gotowe keeps mapOrLessonNotes optional, records sanitized notes, and survives malformed values", () => {
  const readyBase = {
    report: "Zrobione.",
    realRun: { status: "tak", details: "Uruchomiono komendę." },
    selfCheck: ["Sprawdź wynik."],
  };

  // Schema check: mapOrLessonNotes is optional in both oddaj_gotowe and workerOutcomeSchema.
  const firstPath = join(tempDir(), "out-1.json");
  const { tools } = loadExtension({ outcomePath: firstPath, withOn: false });
  const gotowe = tools.get("oddaj_gotowe")!;
  expect(gotowe.parameters.required).toEqual(["report", "realRun", "selfCheck"]);
  expect(gotowe.parameters.properties).toHaveProperty("mapOrLessonNotes");
  expect(workerOutcomeSchema.required).toEqual(["status", "report", "reason"]);
  expect(workerOutcomeSchema.properties).toHaveProperty("mapOrLessonNotes");

  // Without mapOrLessonNotes -> omitted from JSON and validated outcome.
  expect(gotowe.execute("1", readyBase).isError).toBeUndefined();
  const savedWithout = JSON.parse(readFileSync(firstPath, "utf8"));
  expect("mapOrLessonNotes" in savedWithout).toBe(false);
  expect(validateWorkerOutcome(savedWithout)).toEqual({
    status: "ready", report: "Zrobione.", reason: null,
    realRun: { status: "tak", details: "Uruchomiono komendę." },
    selfCheck: ["Sprawdź wynik."],
  });

  // With valid + noisy notes -> trims, collapses whitespace, caps length to 240 and count to 5.
  const secondPath = join(tempDir(), "out-2.json");
  const { tools: tools2 } = loadExtension({ outcomePath: secondPath });
  const longNote = "A".repeat(300);
  const res2 = tools2.get("oddaj_gotowe")!.execute("2", {
    ...readyBase,
    mapOrLessonNotes: ["  Nowy   kontrakt  \n API ", "   ", 42, longNote, "note-3", "note-4", "note-5", "note-6-dropped"],
  });
  expect(res2.isError).toBeUndefined();
  const savedWith = JSON.parse(readFileSync(secondPath, "utf8"));
  expect(savedWith.mapOrLessonNotes).toEqual(["Nowy kontrakt API", "A".repeat(240), "note-3", "note-4", "note-5"]);
  expect(validateWorkerOutcome(savedWith).mapOrLessonNotes).toEqual(["Nowy kontrakt API", "A".repeat(240), "note-3", "note-4", "note-5"]);

  // Malformed mapOrLessonNotes (string, number, object, empty/blank arrays) never rejects oddaj_gotowe or validateWorkerOutcome.
  for (const bad of ["not an array", 123, { note: "x" }, [], ["   ", null, 7]]) {
    const p = join(tempDir(), "out-bad.json");
    const { tools: t } = loadExtension({ outcomePath: p });
    expect(t.get("oddaj_gotowe")!.execute("3", { ...readyBase, mapOrLessonNotes: bad }).isError).toBeUndefined();
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    expect("mapOrLessonNotes" in parsed).toBe(false);
    expect("mapOrLessonNotes" in validateWorkerOutcome({ ...readyBase, status: "ready", reason: null, mapOrLessonNotes: bad })).toBe(false);
  }
});

test("conditional tool_result reminder hook fires once on out-of-scope or unmapped edits and stays silent otherwise", () => {
  // Missing env / malformed env / empty config / missing pi.on all do nothing safely.
  expect(loadExtension({ reminder: undefined }).handlers.size).toBe(0);
  expect(loadExtension({ reminder: "{not-json" }).handlers.size).toBe(0);
  expect(loadExtension({ reminder: "{}" }).handlers.size).toBe(0);
  expect(loadExtension({ reminder: JSON.stringify({ outputs: ["src/a.ts"] }), withOn: false }).handlers.size).toBe(0);

  const config = JSON.stringify({
    outputs: ["src/billing", "docs/guide.md"],
    capabilities: [["src/billing", "billing"], ["src/core/*.ts", "core"]],
  });
  const { handlers } = loadExtension({ reminder: config });
  const onResult = handlers.get("tool_result");
  expect(onResult).toBeDefined();

  // In-scope AND covered by capabilities -> no reminder (including ./ and cwd prefix).
  expect(onResult!({ toolName: "edit", input: { path: "./src/billing/pay.ts" }, content: [{ type: "text", text: "ok" }] })).toBeUndefined();
  expect(onResult!({ toolName: "write", input: { file_path: join(process.cwd(), "src/billing/invoice.ts") }, content: [{ type: "text", text: "ok" }] })).toBeUndefined();

  // Read-only tools and failed tool calls do not trigger even on unmapped paths.
  expect(onResult!({ toolName: "read", input: { path: "unmapped/secret.ts" }, content: [{ type: "text", text: "data" }] })).toBeUndefined();
  expect(onResult!({ toolName: "edit", input: { path: "unmapped/fail.ts" }, content: [{ type: "text", text: "err" }], isError: true })).toBeUndefined();

  // In-scope (docs/guide.md) but NOT covered by capabilities -> fires ONCE!
  const first = onResult!({ toolName: "edit", input: { path: "./docs/guide.md" }, content: [{ type: "text", text: "edited" }] });
  expect(first?.content?.length).toBe(2);
  expect(first?.content?.[0]).toEqual({ type: "text", text: "edited" });
  expect(first?.content?.[1]?.text).toContain("[Caissa hook]");
  expect(first?.content?.[1]?.text).toContain("(docs/guide.md)");
  expect(first?.content?.[1]?.text).toContain("mapOrLessonNotes");

  // Second trigger in same session NEVER fires (one-time only, no spam).
  expect(onResult!({ toolName: "write", input: { path: "other/unmapped.ts" }, content: [{ type: "text", text: "ok" }] })).toBeUndefined();

  // Separate session: covered by capabilities (src/core/util.ts) but outside outputs -> fires once with normalized cwd path.
  const { handlers: handlers2 } = loadExtension({ reminder: config });
  const secondSession = handlers2.get("tool_result")!({
    toolName: "create",
    input: { file_path: join(process.cwd(), "src/core/util.ts") },
    content: [{ type: "text", text: "created" }],
  });
  expect(secondSession?.content?.[1]?.text).toContain("(src/core/util.ts)");
  expect(handlers2.get("tool_result")!({ toolName: "patch", input: { path: "another/file.ts" } })).toBeUndefined();
});

test("collectWorkerNotes selects latest attempt per task and trims/caps reports", () => {
  const longReport = "R".repeat(420);
  const jobs: WorkJob[] = [
    {
      id: "api", attempt: 0, phase: "complete", workspace: "",
      outcome: { status: "ready", report: "Stary raport", reason: null, mapOrLessonNotes: ["Stara notatka"] },
    },
    {
      id: "api", attempt: 1, phase: "complete", workspace: "",
      outcome: { status: "ready", report: "  Nowy\nraport   API ", reason: null, mapOrLessonNotes: ["Nowy endpoint /v2"] },
    },
    {
      id: "ui", attempt: 0, phase: "complete", workspace: "",
      outcome: { status: "ready", report: longReport, reason: null },
    },
    {
      id: "empty", attempt: 0, phase: "waiting", workspace: "",
    },
  ];
  const summaries = collectWorkerNotes(jobs);
  expect(summaries).toHaveLength(2);
  expect(summaries[0]).toEqual({ task: "api", report: "Nowy raport API", notes: ["Nowy endpoint /v2"] });
  expect(summaries[1]!.task).toBe("ui");
  expect(summaries[1]!.notes).toEqual([]);
  expect(summaries[1]!.report.length).toBeLessThanOrEqual(350);
  expect(summaries[1]!.report.endsWith("…")).toBe(true);
});

test("capabilityPatterns reads capabilities.tsv patterns and never throws on a broken inventory", () => {
  const dir = tempDir();
  expect(capabilityPatterns(dir)).toEqual([]);
  const tsv = join(dir, "context/map/capabilities.tsv");
  mkdirSync(dirname(tsv), { recursive: true });
  writeFileSync(tsv, "# header\nsrc/billing\tbilling\nsrc/**/*.test.ts\ttests\n");
  const patterns = capabilityPatterns(dir);
  expect(patterns).toEqual(["src/billing", "src/**/*.test.ts"]);
  const covered = (path: string) => patterns.some((pattern) => capabilityMatches(pattern, path));
  expect(covered("src/billing/pay.ts")).toBe(true);
  expect(covered("src/core/a.test.ts")).toBe(true);
  expect(covered("docs/new.md")).toBe(false);

  // A directory, a broken link, a link out of the repo or an oversized file is no inventory, not a dispatch crash.
  const asDir = tempDir();
  mkdirSync(join(asDir, "context/map/capabilities.tsv"), { recursive: true });
  expect(capabilityPatterns(asDir)).toEqual([]);
  const broken = tempDir();
  mkdirSync(join(broken, "context/map"), { recursive: true });
  symlinkSync(join(broken, "missing.tsv"), join(broken, "context/map/capabilities.tsv"));
  expect(capabilityPatterns(broken)).toEqual([]);
  const linkedParent = tempDir();
  symlinkSync(join(dir, "context"), join(linkedParent, "context"));
  expect(capabilityPatterns(linkedParent)).toEqual([]);
  writeFileSync(tsv, `src/x\tx\n${"#".repeat(300 * 1024)}\n`);
  expect(capabilityPatterns(dir)).toEqual([]);
});

test("map reminder fires only for write tools, accepts /private/var paths and the older [pattern, id] format", () => {
  const config = JSON.stringify({ outputs: ["src/billing"], capabilities: ["src/billing"] });
  const fire = (event: Record<string, unknown>) => loadExtension({ reminder: config }).handlers.get("tool_result")!(event);
  // A read-only tool omp may add later (not on any list) stays silent; a write tool outside outputs fires.
  expect(fire({ toolName: "lsp_hover", input: { path: "unmapped/a.ts" } })).toBeUndefined();
  expect(fire({ toolName: "ast_edit", input: { path: "unmapped/a.ts" } })?.content?.at(-1)?.text).toContain("(unmapped/a.ts)");
  // The same file under the other spelling of the macOS temp root is inside outputs.
  const previous = process.cwd();
  const work = realpathSync(tempDir());
  try {
    process.chdir(work);
    for (const spelling of [work, work.replace(/^\/private(?=\/var\/)/, ""), `/private${work}`.replace("/private/private/", "/private/")]) {
      expect(fire({ toolName: "edit", input: { path: `${spelling}/src/billing/a.ts` } })).toBeUndefined();
    }
  } finally { process.chdir(previous); }
  const legacy = loadExtension({ reminder: JSON.stringify({ outputs: ["src/billing"], capabilities: [["src/billing", "billing"]] })}).handlers.get("tool_result")!;
  expect(legacy({ toolName: "edit", input: { path: "src/billing/a.ts" } })).toBeUndefined();
});

test("mapsTask stays backward-compatible without notes and appends capped worker context when present", () => {
  const base = mapsTask("incremental", "abc123", "def456", ["src/a.ts"], "job-1");
  expect(base).toContain("Ścieżki, które mapy nazywają albo których nie pokrywa capabilities.tsv: src/a.ts.");
  expect(base).not.toContain("Kontekst od workerów");
  expect(mapsTask("incremental", "abc123", "def456", ["src/a.ts"], "job-1", [])).toBe(base);

  // Incremental mode with 0 hits but explicit worker map notes.
  const notes = [
    { task: "billing", report: "Dodano walidację VAT.", notes: ["Kontrakt faktury wymaga pola taxId."] },
  ];
  expect(hasWorkerMapNotes(notes)).toBe(true);
  expect(hasWorkerMapNotes([{ task: "x", report: "ok", notes: [] }])).toBe(false);
  const withNotes = mapsTask("incremental", "abc123", "def456", [], "job-1", notes);
  expect(withNotes).toContain("Ścieżki z diffu bez bezpośredniego trafienia w prozie map, ale workerzy zgłosili notatki do map — sprawdź diff i notatki.");
  expect(withNotes).toContain("Kontekst od workerów (zweryfikuj w kodzie przed wpisaniem do map; lekcji nadal nie dopisujesz do lessons.md):");
  expect(withNotes).toContain("- billing: notatki: Kontrakt faktury wymaga pola taxId. | raport: Dodano walidację VAT.");

  // Cap check: many long worker entries get capped to ~1200 chars for the worker block.
  const huge = Array.from({ length: 12 }, (_, i) => ({
    task: `task-${i}`,
    report: "Opis ".repeat(60),
    notes: [`Notatka ${i}: ${"x".repeat(120)}`],
  }));
  const fullWithHuge = mapsTask("full", undefined, "def456", [], "job-2", huge);
  const blockStart = fullWithHuge.indexOf("Kontekst od workerów");
  const blockEnd = fullWithHuge.indexOf("\nZwróć wyłącznie JSON:");
  expect(blockStart).toBeGreaterThan(-1);
  expect(blockEnd - blockStart).toBeLessThanOrEqual(1205);
});

test("lessonCandidatesSection returns empty on clean runs and emits targeted bullets when signals trigger", () => {
  // Clean run (even with ordinary worker reports and lessons within budget).
  expect(lessonCandidatesSection({
    attempt: 0,
    hadTargetConflict: false,
    outOfScope: [],
    workerNotes: [{ task: "a", report: "Zrobione.", notes: [] }],
    lessonsTotalWords: 400,
    lessonsBudget: 800,
  })).toEqual([]);

  // All signals triggered.
  const lines = lessonCandidatesSection({
    attempt: 2,
    hadTargetConflict: true,
    outOfScope: ["package.json", "src/shared.ts", "package.json"],
    workerNotes: [
      { task: "a", report: "ok", notes: [] },
      { task: "b", report: "ok", notes: ["Migration wymaga pustej tabeli."] },
    ],
    lessonsTotalWords: 950,
    lessonsBudget: 800,
  });
  const text = lines.join("\n");
  expect(lines[0]).toBe("");
  expect(lines[1]).toBe("## Kandydaci do zasad i map (lessons.md / AGENTS.md)");
  expect(text).toContain("- Poprawka FAIL→PASS (rundy: 3): sprawdź, czy przyczyna awarii wymaga trwałej zasady.");
  expect(text).toContain("- Konflikt z celem w trakcie lądowania.");
  expect(text).toContain("- Zmiany poza zakresem głównym: package.json, src/shared.ts");
  expect(text).toContain("- Notatki workerów: b: Migration wymaga pustej tabeli.");
  expect(text).toContain("- context/foundation/lessons.md ma 950 słów (powyżej budżetu 800) — rozważ przycięcie przez 10x-lesson.");
  expect(lines.at(-1)).toBe("_Filtr przed zapisem (10x-lesson): czy zdanie będzie prawdziwe za miesiąc bez SHA i czy brak tej zasady kosztował realny czas?_");
});

test("references/pawn.md stays within the 220-word budget and documents worker context verification", () => {
  const pawn = readFileSync(join(import.meta.dir, "../references/pawn.md"), "utf8");
  const words = pawn.trim().split(/\s+/).filter(Boolean).length;
  expect(words).toBeLessThanOrEqual(220);
  expect(pawn).toContain("Kontekst od workerów");
});

test("launch warns in stderr only for the same planned file (T167 kept for directories) and caps the removed-files list", () => {
  const project = tempDir();
  mkdirSync(join(project, "src/lib"), { recursive: true });
  // Our outputs: a file and a directory; the other job's overlap as scanLiveJobs reports it.
  expect(samePlannedFiles(project, ["summary.md", "src/lib"], ["summary.md", "src/lib", "src"])).toEqual(["summary.md"]);
  expect(samePlannedFiles(project, ["src/lib/a.ts"], ["src/lib"])).toEqual([]);
  expect(samePlannedFiles(project, ["New.md"], ["new.md"])).toEqual(["new.md"]);

  expect(removedSourcesWarning("cleanup.json", [])).toBeUndefined();
  const many = Array.from({ length: 12 }, (_, i) => `tmp/f${i}.ts`);
  const warning = removedSourcesWarning("cleanup.json", many)!;
  expect(warning).toContain("tmp/f7.ts (+4)");
  expect(warning).not.toContain("tmp/f8.ts");
});
