import "./test-home.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Brief } from "./outcome.ts";
import { ancestors, assignUnownedOutputs, readyTasks, validateQueenResult, validateWorkerOutcome, validateWorkPlan } from "./work.ts";
import type { WorkTask } from "./work.ts";
import { playerReport } from "./work.ts";
import type { WorkJob } from "./work.ts";

const brief: Brief = { goal: "Assemble a coherent course", context: "Use only approved facts", constraints: [], inputs: ["facts.md"], outputs: ["lessons", "guide.md"], acceptance: [{ id: "coherence", requirement: "Guide uses both lessons" }], checks: [] };
const task = (id: string, outputs: string[], dependsOn: string[] = []): WorkTask => ({ id, instructions: `Write ${id} using the provided facts`, outputs, dependsOn });
const a = task("a", ["lessons/a.md"]), b = task("b", ["lessons/b.md"]), guide = task("guide", ["guide.md"], ["a", "b"]);
const plan = { rationale: "Independent lessons followed by a guide", tasks: [guide, a, b] };

test("kind docs stays only on tasks whose outputs are documentation; otherwise the task goes to the regular worker", () => {
  const docsBrief = { ...brief, outputs: ["lessons", "guide.md", "context/changes/x", "src/a.ts"] };
  const kinds = validateWorkPlan({ ...plan, tasks: [
    { ...a, kind: "docs" }, { ...b, kind: "docs" }, { ...guide, kind: "docs" },
    { ...task("archive", ["context/changes/x"]), kind: "docs" }, { ...task("code", ["src/a.ts", "README.md"]), kind: "docs" }, task("lessons", ["lessons/c.md"]),
    { ...task("near", ["contextual/a.ts"]), kind: "docs" },
  ] }, { ...docsBrief, outputs: [...docsBrief.outputs, "contextual/a.ts"] }).tasks.map((entry) => [entry.id, entry.kind]);
  expect(kinds).toEqual([["a", "docs"], ["b", "docs"], ["guide", "docs"], ["archive", "docs"], ["code", undefined], ["lessons", undefined], ["near", undefined]]);
  // A bare "context" may be a file of that name, so only context/** counts.
  expect(validateWorkPlan({ ...plan, tasks: [a, b, guide, { ...task("file", ["context"]), kind: "docs" }] }, { ...brief, outputs: [...brief.outputs, "context"] }).tasks[3]!.kind).toBeUndefined();
});

test("allocation allows supporting outputs while rejecting ambiguous owners and missing primary outputs", () => {
  expect(validateWorkPlan(plan, brief).tasks.map((entry) => entry.id)).toEqual(["guide", "a", "b"]);
  expect(() => validateWorkPlan({ ...plan, tasks: [a, task("other", ["lessons"], ["a"]), guide] }, brief)).toThrow("ownership conflict");
  expect(() => validateWorkPlan({ ...plan, tasks: [a, task("other", ["lessons/A.md"]), guide] }, brief)).toThrow("ownership conflict");
  expect(() => validateWorkPlan({ ...plan, tasks: [a, b] }, brief)).toThrow("Unassigned");
  const extended = validateWorkPlan({ ...plan, tasks: [a, b, task("support", ["facts.md"]), guide] }, brief);
  expect(readyTasks(extended, new Set(), new Set()).map((entry) => entry.id)).toEqual(["a", "b", "support"]);
  expect(() => validateWorkPlan({ ...plan, tasks: [a, a, guide] }, brief)).toThrow("unique");
});

test("unassigned approved outputs get one compatible task owner without crossing docs or other scopes", () => {
  const result = assignUnownedOutputs(plan, { ...brief, outputs: [...brief.outputs, "scripts/verify"] });
  expect(result.assignments).toEqual([{ output: "scripts/verify", taskId: "guide" }]);
  expect(result.plan.tasks.filter((entry) => entry.outputs.includes("scripts/verify")).map((entry) => entry.id)).toEqual(["guide"]);
  expect(validateWorkPlan(result.plan, { ...brief, outputs: [...brief.outputs, "scripts/verify"] })).toEqual(result.plan);

  const docsPlan = { rationale: "Documentation only", tasks: [{ ...task("docs", ["guide.md"]), kind: "docs" as const }] };
  expect(() => assignUnownedOutputs(docsPlan, { ...brief, outputs: ["guide.md", "src/verify.ts"] })).toThrow("Unassigned approved output: src/verify.ts");
  const conflicting = { rationale: "Ambiguous owner", tasks: [task("a", ["scripts/verify"]), task("b", ["scripts/verify"])] };
  expect(() => assignUnownedOutputs(conflicting, { ...brief, outputs: ["scripts/verify"] })).toThrow(/ownership conflict/);
});

// F-02 app-shell-and-design-tokens: package.json had one owner in outputs; other tasks edited it out of scope.
test("a shared manifest in two tasks' outputs never starts; the queen gives it one owner that others depend on", () => {
  const manifestBrief = { ...brief, outputs: ["a.md", "b.md"] };
  expect(() => validateWorkPlan({ rationale: "Two independent tasks", tasks: [task("a", ["a.md", "package.json"]), task("b", ["b.md", "package.json"])] }, manifestBrief)).toThrow("ownership conflict");
  expect(readFileSync(join(import.meta.dir, "../references/queen.md"), "utf8")).toContain("The manifest and lockfile (`package.json`) belong to one task");
});

test("one owner's nested scopes normalize regardless of order without granting another owner access", () => {
  const nested = validateWorkPlan({ rationale: "One owner of lessons", tasks: [
    task("author", ["lessons/a.md", "lessons", "lessons/sub", "lessons", "guide.md"]),
  ] }, brief);
  expect(nested.tasks[0].outputs).toEqual(["lessons", "guide.md"]);
  expect(() => validateWorkPlan({ ...nested, tasks: [...nested.tasks, task("other", ["lessons/sub/new.md"])] }, brief)).toThrow("ownership conflict");
});

test("dependency readiness is independent of document order and never redispatches an active owner", () => {
  const approved = validateWorkPlan(plan, brief);
  expect(readyTasks(approved, new Set(), new Set()).map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(readyTasks(approved, new Set(["a"]), new Set(["a", "b"]))).toEqual([]);
  expect(readyTasks(approved, new Set(["a", "b"]), new Set(["a", "b"])).map((entry) => entry.id)).toEqual(["guide"]);
  const diamond = { ...plan, tasks: [a, task("b", b.outputs, ["a"]), guide] };
  expect(ancestors(validateWorkPlan(diamond, brief), guide).map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(() => validateWorkPlan({ ...plan, tasks: [task("a", a.outputs, ["guide"]), b, guide] }, brief)).toThrow("cycle");
  expect(() => validateWorkPlan({ ...plan, tasks: [a, b, { ...guide, dependsOn: ["missing"] }] }, brief)).toThrow("Unknown");
});

test("allocation bounds model fan-out while allowing an indivisible single-owner result", () => {
  const one = { rationale: "One coherent material", tasks: [task("author", ["lessons", "guide.md"])] };
  expect(validateWorkPlan(one, brief).tasks[0].outputs).toEqual(["lessons", "guide.md"]);
  const eight = { rationale: "Seven independent lessons and one guide", tasks: [
    ...Array.from({ length: 7 }, (_, index) => task(`lesson-${index}`, [`lessons/${index}.md`])),
    task("guide", ["guide.md"]),
  ] };
  expect(validateWorkPlan(eight, brief).tasks.map((entry) => entry.id)).toEqual(["lesson-0", "lesson-1", "lesson-2", "lesson-3", "lesson-4", "lesson-5", "lesson-6", "guide"]);
  expect(() => validateWorkPlan({ ...eight, tasks: [...eight.tasks, task("extra", ["lessons/extra.md"])] }, brief)).toThrow("one to eight");
  expect(() => validateWorkPlan({ ...one, tasks: [] }, brief)).toThrow("one to eight");
});

test("queen refusal accepts an empty reason and extra keys but not a conflicting plan", () => {
  expect(() => validateQueenResult({ status: "blocked", reason: "No source", missing: [] }, brief)).toThrow("missing prerequisites");
  expect(() => validateQueenResult({ status: "blocked", reason: "No source", missing: ["source"], ...plan }, brief)).toThrow("not a plan");
  expect(validateQueenResult({ status: "blocked", reason: " ", missing: ["source"], note: "extra" }, brief)).toEqual({ status: "blocked", reason: " ", missing: ["source"] });
  // The native client gets the queen branches merged into one object of optional fields (Q13): the controller still decides the shape.
  for (const value of [{}, { status: "ready" }]) expect(() => validateQueenResult(value, brief)).toThrow("rationale and one to eight tasks");
  expect(validateQueenResult({ ...plan, reason: "x", missing: ["y"] }, brief)).toEqual(validateWorkPlan(plan, brief));
});

test("worker completion accepts extra keys and an empty reason, and rejects a contradictory ready reason", () => {
  for (const result of [
    "Blocked: missing source", { report: "Ready" }, { status: "complete", report: "Ready", reason: null },
    { status: "ready", report: "Cannot proceed", reason: "Missing decision" },
  ]) expect(() => validateWorkerOutcome(result)).toThrow("Worker must return");
  expect(validateWorkerOutcome({ status: "ready", report: "Done", reason: "", extra: true })).toEqual({ status: "ready", report: "Done", reason: null });
  expect(validateWorkerOutcome({ status: "blocked", report: "Cannot proceed", reason: " " })).toEqual({ status: "blocked", report: "Cannot proceed", reason: null });
  expect(validateWorkerOutcome({ status: "blocked", report: "Cannot proceed", reason: null, note: 1 })).toEqual({ status: "blocked", report: "Cannot proceed", reason: null });
});

test("malformed or incomplete player fields do not break an otherwise ready worker", () => {
  const ready = { status: "ready" as const, report: "Finished", reason: null };
  for (const fields of [
    {}, { realRun: { status: "tak", details: "Command executed." } },
    { realRun: { status: "maybe", details: "Uncertain." }, selfCheck: ["Open the result."] },
    { realRun: { status: { toString: null }, details: "Bad status." }, selfCheck: ["Open the result."] },
    { realRun: { status: "tak", details: " " }, selfCheck: ["Open the result."] },
    ...[[], [""], [1], ["a", "b", "c", "d"], "Open"].map(selfCheck => ({ realRun: { status: "tak", details: "Command executed." }, selfCheck })),
  ]) {
    expect(validateWorkerOutcome({ ...ready, ...fields })).toEqual(ready);
  }
});

test("player report uses the worst declaration and latest attempt of every task", () => {
  const job = (id: string, status?: "tak" | "nie" | "nie dotyczy", attempt = 0): WorkJob => ({
    id, attempt, phase: "complete", workspace: "",
    outcome: validateWorkerOutcome({ status: "ready", report: "Done", reason: null,
      ...(status ? { realRun: { status, details: `${id}: ${status}` }, selfCheck: [`Check ${id}.`] } : {}),
    }),
  });
  const yes = job("code", "tak"), no = job("page", "nie"), na = job("text", "nie dotyczy"), unknown = job("old");
  for (const [jobs, status] of [
    [[yes, no, na], "nie"], [[na, no, yes], "nie"], [[yes, na], "tak"],
    [[na], "nie dotyczy"], [[yes, unknown], "nieznany"], [[no, unknown], "nie"], [[], "nieznany"],
  ] as [WorkJob[], string][]) expect(playerReport(jobs).declaration).toStartWith(`Prawdziwy przebieg: ${status} — `);
  expect(playerReport([yes, unknown]).selfCheck).toEqual([]);
  const repaired = playerReport([no, yes, job("page", "tak", 1)]);
  expect(repaired.declaration).toContain("page: tak");
  expect(repaired.declaration).not.toContain("page: nie");
  expect(repaired.selfCheck).toEqual(["Check page.", "Check code."]);
});
