import { safePath } from "./outcome.ts";
import type { Brief } from "./outcome.ts";
import { covers, object, portable, text } from "./shared.ts";
import { sanitizeMapOrLessonNotes } from "./omp-report-tools.ts";

export type WorkTask = { id: string; instructions: string; dependsOn: string[]; outputs: string[]; kind?: "docs" };
// Documentation for the light docs role: Markdown anywhere or anything under context/.
export const docsPath = (path: string) => /\.md$/i.test(path) || path.startsWith("context/");
export type WorkPlan = { rationale: string; tasks: WorkTask[] };
export type WorkJob = {
  id: string; attempt: number; phase: "waiting" | "running" | "complete" | "blocked";
  workspace: string; pid?: number; startedAt?: string; finishedAt?: string; problem?: string;
  branch?: string; dependencies?: { id: string; commit: string }[];
  startSha?: string; resultCommit?: string; resultTree?: string;
  outOfScope?: string[];
  committedUntracked?: string[];
  role?: "worker" | "docs";
  outcome?: WorkerOutcome;
};
export type WorkState = { planDigest: string; jobs: WorkJob[] };

const workPlanSchema = {
  type: "object", additionalProperties: false, required: ["rationale", "tasks"],
  properties: {
    rationale: { type: "string" },
    tasks: { type: "array", minItems: 1, maxItems: 8, items: {
      type: "object", additionalProperties: false, required: ["id", "instructions", "dependsOn", "outputs"],
      properties: {
        id: { type: "string", pattern: "^[a-z][a-z0-9-]{0,47}$" }, instructions: { type: "string" },
        dependsOn: { type: "array", items: { type: "string" } },
        outputs: { type: "array", minItems: 1, items: { type: "string" } },
        kind: { type: "string", enum: ["docs"], description: "Tylko gdy wszystkie outputs to pliki .md albo context/** (archiwum, Progress, roadmapa); zadanie dostanie lżejszy model dokumentacji." },
      },
    } },
  },
};

export type QueenRefusal = { status: "blocked"; reason: string; missing: string[] };
export const queenResultSchema = {
  type: "object",
  anyOf: [workPlanSchema, {
    type: "object", additionalProperties: true, required: ["status", "reason", "missing"],
    properties: {
      status: { type: "string", enum: ["blocked"] }, reason: { type: "string" },
      missing: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    },
  }],
};
export function validateQueenResult(value: unknown, brief: Brief): WorkPlan | QueenRefusal {
  if (!object(value) || value.status !== "blocked") return validateWorkPlan(value, brief);
  if (typeof value.reason !== "string" || !Array.isArray(value.missing) || !value.missing.length || !value.missing.every(text) ||
      "rationale" in value || "tasks" in value) throw new Error("Queen refusal requires a reason and missing prerequisites, not a plan.");
  return { status: "blocked", reason: value.reason, missing: value.missing };
}

export type RealRun = { status: "tak" | "nie" | "nie dotyczy"; details: string };
export type WorkerOutcome = { status: "ready" | "blocked"; report: string; reason: string | null; realRun?: RealRun; selfCheck?: string[]; mapOrLessonNotes?: string[] };
export const workerOutcomeSchema = {
  type: "object", additionalProperties: true, required: ["status", "report", "reason"],
  properties: {
    status: { type: "string", enum: ["ready", "blocked"] }, report: { type: "string", minLength: 1 },
    reason: { anyOf: [{ type: "string" }, { type: "null" }] },
    realRun: {
      type: "object", required: ["status", "details"],
      description: "Czy naprawdę uruchomiono zmienioną ścieżkę (program, komendę, stronę), nie tylko testy na stubach. Jedno zdanie co dokładnie; nie dotyczy np. treści bez kodu. Ślad wykonania umieść w report lub dowodach.",
      properties: { status: { type: "string", enum: ["tak", "nie", "nie dotyczy"] }, details: { type: "string", minLength: 1 } },
    },
    selfCheck: {
      type: "array", minItems: 1, maxItems: 3, items: { type: "string", minLength: 1 },
      description: "1–3 kroki dla gracza: jak sprawdzić samemu. Prosty język, bez SHA, ID i technicznych ścieżek, chyba że niezbędne do komendy.",
    },
    mapOrLessonNotes: {
      type: "array", maxItems: 5, items: { type: "string", minLength: 1 },
      description: "Opcjonalne 0–5 krótkich zdań (do 240 znaków): zmieniony kontrakt, architektura lub odkryta pułapka dla map albo zasad repo.",
    },
  },
};

export function validateWorkerOutcome(value: unknown): WorkerOutcome {
  if (!object(value) || !["ready", "blocked"].includes(String(value.status)) || !text(value.report) ||
      (value.status === "ready" && text(value.reason))) throw new Error("Worker must return ready with report and null reason, or blocked with report and reason.");
  const status = value.status as WorkerOutcome["status"];
  const realRun = value.realRun;
  const valid = object(realRun) && typeof realRun.status === "string" && ["tak", "nie", "nie dotyczy"].includes(realRun.status) && text(realRun.details) &&
    Array.isArray(value.selfCheck) && value.selfCheck.length >= 1 && value.selfCheck.length <= 3 && value.selfCheck.every(text);
  const notes = sanitizeMapOrLessonNotes(value.mapOrLessonNotes);
  return {
    status, report: value.report, reason: status === "blocked" && text(value.reason) ? value.reason : null,
    ...(valid ? { realRun: { status: realRun.status as RealRun["status"], details: (realRun.details as string).replace(/\s+/g, " ").trim() }, selfCheck: value.selfCheck as string[] } : {}),
    ...(notes ? { mapOrLessonNotes: notes } : {}),
  };
}

export type WorkerNoteSummary = { task: string; report: string; notes: string[] };
export function collectWorkerNotes(jobs: WorkJob[] = []): WorkerNoteSummary[] {
  const latest = new Map<string, WorkJob>();
  for (const job of jobs) if (!latest.has(job.id) || latest.get(job.id)!.attempt <= job.attempt) latest.set(job.id, job);
  const summaries: WorkerNoteSummary[] = [];
  for (const job of latest.values()) {
    const notes = sanitizeMapOrLessonNotes(job.outcome?.mapOrLessonNotes) ?? [];
    const rawReport = typeof job.outcome?.report === "string" ? job.outcome.report.replace(/\s+/g, " ").trim() : "";
    const report = rawReport.length > 350 ? rawReport.slice(0, 349).trimEnd() + "…" : rawReport;
    if (!notes.length && !report) continue;
    summaries.push({ task: job.id, report, notes });
  }
  return summaries;
}

// Latest result per task; retained correction results carry their original declaration.
export function playerReport(jobs: WorkJob[] = []) {
  const latest = new Map<string, WorkJob>();
  for (const job of jobs) if (!latest.has(job.id) || latest.get(job.id)!.attempt <= job.attempt) latest.set(job.id, job);
  const outcomes = [...latest.values()].map(job => job.outcome);
  const rank = ["nie", "nieznany", "tak", "nie dotyczy"];
  const status = outcomes.length ? outcomes.map(outcome => outcome?.realRun?.status ?? "nieznany")
    .reduce((worst, next) => rank.indexOf(next) < rank.indexOf(worst) ? next : worst) : "nieznany";
  const details = outcomes.map(outcome => outcome?.realRun?.details ?? "Brak deklaracji workera.").join(" ");
  const steps = outcomes.flatMap(outcome => outcome?.selfCheck ?? []);
  return {
    declaration: `Prawdziwy przebieg: ${status} — ${details || "Brak deklaracji workera."}`,
    selfCheck: outcomes.length && outcomes.every(outcome => outcome?.realRun) ? steps : [],
  };
}

export function readyTasks(plan: WorkPlan, completed: Set<string>, started: Set<string>): WorkTask[] {
  return plan.tasks.filter((task) => !started.has(task.id) && task.dependsOn.every((id) => completed.has(id)));
}

export type AssignedOutput = { output: string; taskId: string };
export function assignUnownedOutputs(value: unknown, brief: Brief): { plan: WorkPlan; assignments: AssignedOutput[] } {
  const plan = validateWorkPlan(value, { ...brief, outputs: [] });
  const assignments: AssignedOutput[] = [];
  for (const output of brief.outputs) {
    if (plan.tasks.some((task) => task.outputs.some((path) => covers(output, path) || covers(path, output)))) continue;
    const owner = plan.tasks.find((task) =>
      (task.kind !== "docs" || docsPath(output)) &&
      plan.tasks.every((other) => other.id === task.id || other.outputs.every((path) => !covers(output, path) && !covers(path, output))));
    if (!owner) continue;
    owner.outputs.push(safePath(output));
    assignments.push({ output, taskId: owner.id });
  }
  return { plan: validateWorkPlan(plan, brief), assignments };
}

export function validateWorkPlan(value: unknown, brief: Brief): WorkPlan {
  if (!object(value) || !text(value.rationale) || !Array.isArray(value.tasks) || !value.tasks.length || value.tasks.length > 8) throw new Error("Queen must provide a rationale and one to eight tasks.");
  const tasks = value.tasks.map((row): WorkTask => {
    if (!object(row) || !text(row.id) || !/^[a-z][a-z0-9-]{0,47}$/.test(row.id) || !text(row.instructions) || !Array.isArray(row.dependsOn) || !row.dependsOn.every(text) || !Array.isArray(row.outputs) || !row.outputs.length) throw new Error("Invalid worker task identity, instructions, dependencies or outputs.");
    const declared = row.outputs.map(safePath);
    const outputs = declared.filter((path, index) => !declared.some((other, otherIndex) =>
      otherIndex !== index && covers(other, path) && (!covers(path, other) || otherIndex < index)));
    if (new Set(row.dependsOn).size !== row.dependsOn.length || row.dependsOn.includes(row.id)) throw new Error(`Invalid dependencies for ${row.id}.`);
    // kind docs outside documentation outputs is dropped: the task goes to the regular worker.
    return { id: row.id, instructions: row.instructions, dependsOn: row.dependsOn, outputs, ...(row.kind === "docs" && outputs.every(docsPath) ? { kind: "docs" as const } : {}) };
  });
  const ids = new Set(tasks.map((task) => task.id));
  if (ids.size !== tasks.length) throw new Error("Task IDs must be unique.");
  const owned: { path: string; id: string }[] = [];
  for (const task of tasks) {
    if (task.dependsOn.some((id) => !ids.has(id))) throw new Error(`Unknown dependency for ${task.id}.`);
    for (const path of task.outputs) {
      const key = portable(path);
      const collision = owned.find((entry) => covers(entry.path, key) || covers(key, entry.path));
      if (collision) throw new Error(`Output ownership conflict: ${task.id}/${path} overlaps ${collision.id}/${collision.path}. Assign one owner, not last-writer-wins.`);
      owned.push({ path: key, id: task.id });
    }
  }
  for (const output of brief.outputs) if (!tasks.some((task) => task.outputs.some((path) => covers(output, path) || covers(path, output)))) throw new Error(`Unassigned approved output: ${output}`);
  const completed = new Set<string>();
  while (completed.size < tasks.length) {
    const next = readyTasks({ rationale: value.rationale, tasks }, completed, completed);
    if (!next.length) throw new Error("Worker dependencies contain a cycle.");
    for (const task of next) completed.add(task.id);
  }
  return { rationale: value.rationale, tasks };
}

export function ancestors(plan: WorkPlan, task: WorkTask): WorkTask[] {
  const result: WorkTask[] = [];
  const seen = new Set<string>();
  const byId = new Map(plan.tasks.map((entry) => [entry.id, entry]));
  function visit(id: string) {
    if (seen.has(id)) return;
    seen.add(id);
    const parent = byId.get(id);
    if (!parent) throw new Error(`Missing dependency: ${id}`);
    for (const dependency of parent.dependsOn) visit(dependency);
    result.push(parent);
  }
  for (const id of task.dependsOn) visit(id);
  return result;
}

