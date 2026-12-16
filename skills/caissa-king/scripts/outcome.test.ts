import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivedInputs, assertCandidate, copyInputs, hasAutoTenXDocs, requireProof, reviewDisposition, tenXDocsCriterion, tenXPartialCriterion, validateBrief, validateModels, validateReview } from "./outcome.ts";
import type { Brief, Models, Run } from "./outcome.ts";

const temporary: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "caissa-integrity-"));
  temporary.push(path);
  return path;
}
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

const brief: Brief = {
  goal: "Revise the summary", context: "Preserve the approved source facts", constraints: [],
  inputs: ["source.md"], outputs: ["summary.md"],
  acceptance: [{ id: "facts", requirement: "Preserve source facts" }, { id: "scope", requirement: "No invented decisions" }], checks: [],
};
const models: Models = { queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } };

test("model PASS cannot override a failed mandatory check or grant unlimited corrections", () => {
  const review = { candidate: "digest", verdict: "PASS" as const, criteria: [{ id: "facts", passed: true, evidence: "observed" }] };
  expect(reviewDisposition(review, [{ exit: 1 }], 0)).toBe("correct");
  expect(reviewDisposition(review, [{ exit: 1 }], 1)).toBe("correct");
  expect(reviewDisposition(review, [{ exit: 1 }], 2)).toBe("triage");
  expect(() => reviewDisposition(review, [{ exit: 1 }], 3)).toThrow();
  expect(reviewDisposition(review, [{ exit: 0 }], 2)).toBe("complete");
  expect(reviewDisposition({ ...review, verdict: "FAIL" }, [{ exit: 0 }], 2)).toBe("triage");
  expect(reviewDisposition(undefined, [{ exit: 1 }], 1)).toBe("correct");
});

test("independence is model family, not merely a different model name", () => {
  expect(() => validateModels({ ...models, arbiter: { client: "omp", model: "openai-codex/gpt-6.1-sol" } }, true)).toThrow("different model family");
  expect(validateModels(models, true).arbiter.client).toBe("claude");
});

test("trials reject Astra and missing model selection instead of inheriting defaults", () => {
  expect(() => validateModels({ ...models, worker: { client: "omp", model: "openai-codex/gpt-6-astra" } }, true)).toThrow();
  expect(() => validateModels({ ...models, worker: { client: "omp" } }, true)).toThrow();
});

test("brief paths cannot escape the isolated workspace", () => {
  expect(() => validateBrief({ ...brief, outputs: ["../source.md"] })).toThrow();
  expect(() => validateBrief({ ...brief, inputs: ["/etc/passwd"] })).toThrow();
});

test("execution rejects unknown delivery modes, malformed setup and environment artifacts", () => {
  expect(() => validateBrief({ ...brief, delivery: { mode: "publish" } })).toThrow("Delivery mode");
  expect(() => validateBrief({ ...brief, setup: { argv: [] } })).toThrow("argv");
  expect(() => validateBrief({ ...brief, setup: { argv: ["bun", "run", "setup"], timeoutMs: 0 } })).toThrow();
  for (const path of [".env", "config/.env.test", ".ENV", ".Env.local", "src/.ENV.local", "config/.Env/data"]) {
    expect(() => validateBrief({ ...brief, inputs: [path] })).toThrow("Environment");
    expect(() => validateBrief({ ...brief, outputs: [path] })).toThrow("Environment");
  }
});

test("generated files name an output path and a nonempty argv", () => {
  const output = brief.outputs[0]!;
  expect(validateBrief({ ...brief, generated: [{ path: output, argv: ["npm", "run", "gen"] }] }).generated).toEqual([{ path: output, argv: ["npm", "run", "gen"] }]);
  expect(() => validateBrief({ ...brief, generated: [{ path: "elsewhere.ts", argv: ["npm", "run", "gen"] }] })).toThrow("outputs");
  expect(() => validateBrief({ ...brief, generated: [{ path: output, argv: [] }] })).toThrow("argv");
  expect(() => validateBrief({ ...brief, generated: [] })).toThrow("argv");
  expect(() => validateBrief({ ...brief, generated: [{ path: output, argv: ["a"] }, { path: output, argv: ["b"] }] })).toThrow("unikalne");
});

// S-03 client-app: twice on 2026-10-22 a criterion demanded executed evidence that no brief check gave, so no round could pass it.
test("a criterion's checks must name brief checks; without the field the brief validates as before", () => {
  const checks = [{ name: "smoke", argv: ["npm", "run", "smoke"] }];
  const missing = { ...brief, checks, acceptance: [{ id: "a-smoke-docs", requirement: "Executed smoke", checks: ["smoke:prod"] }] };
  expect(() => validateBrief(missing)).toThrow("Kryterium a-smoke-docs wskazuje checki, których nie ma w briefie: smoke:prod. Dodaj je do checks albo popraw nazwy (są: smoke).");
  expect(() => validateBrief({ ...missing, acceptance: [{ id: "a-ui", requirement: "Render", checks: [] }] })).toThrow("Kryterium a-ui: checks musi być niepustą listą");
  const linked = { ...missing, acceptance: [{ id: "a-smoke-docs", requirement: "Executed smoke", checks: ["smoke"] }] };
  expect(validateBrief(linked).acceptance).toEqual(linked.acceptance);
  expect(validateBrief(brief).acceptance).toEqual(brief.acceptance);
});

// Player 2026-10-22 („pakiet A”): proof is mandatory for a new brief; an approved brief of an older job still loads.
test("a new brief names the proof of every criterion: checks, controller screens or files", () => {
  expect(() => requireProof(validateBrief(brief))).toThrow("Kryteria bez dowodu: facts, scope. Każde kryterium mówi, czym je udowodnić");
  const proven = { ...brief, tools: ["browser"], checks: [{ name: "smoke", argv: ["npm", "run", "smoke"] }], acceptance: [{ id: "a", requirement: "Smoke", checks: ["smoke"] }, { id: "b", requirement: "Looks right", screens: true }, { id: "c", requirement: "Facts kept", files: ["summary.md"] }] };
  expect(requireProof(validateBrief(proven)).acceptance).toEqual(proven.acceptance);
  expect(() => validateBrief({ ...proven, tools: [] })).toThrow("Kryterium b: screens: true wymaga joba z browser albo preview");
  expect(() => validateBrief({ ...brief, acceptance: [{ id: "c", requirement: "Facts", files: [] }] })).toThrow("Kryterium c: files musi być niepustą listą");
  expect(() => validateBrief({ ...brief, acceptance: [{ id: "c", requirement: "Facts", files: ["../secret.md"] }] })).toThrow();
  expect(validateBrief(brief).acceptance).toEqual(brief.acceptance);
});

test("brief tools preserve omission and accept only unique allowed strings", () => {
  expect(validateBrief(brief)).not.toHaveProperty("tools");
  expect(validateBrief({ ...brief, tools: [] }).tools).toEqual([]);
  expect(validateBrief({ ...brief, tools: ["browser"] }).tools).toEqual(["browser"]);
  for (const tools of ["browser", null, {}, [1], ["browser", 1], ["unknown"]]) {
    expect(() => validateBrief({ ...brief, tools })).toThrow("Brief tools");
  }
  expect(() => validateBrief({ ...brief, tools: ["browser", "browser"] })).toThrow("unique");
});

test("brief skill and MCP additions are unique names, not configurations", () => {
  expect(validateBrief(brief)).not.toHaveProperty("skills");
  expect(validateBrief({ ...brief, skills: ["research", "tdd"] }).skills).toEqual(["research", "tdd"]);
  expect(validateBrief({ ...brief, skills: [] }).skills).toEqual([]);
  for (const skills of ["research", null, {}, [1], [""], [" "], ["*"], ["research", "research"], ["skrypty"]]) {
    expect(() => validateBrief({ ...brief, skills })).toThrow();
  }
  expect(validateBrief(brief)).not.toHaveProperty("mcp");
  expect(validateBrief({ ...brief, mcp: ["context-mode:context-mode", "local server"] }).mcp).toEqual(["context-mode:context-mode", "local server"]);
  expect(validateBrief({ ...brief, mcp: [] }).mcp).toEqual([]);
  for (const mcp of ["context-mode", null, [""], [" "], [1], ["a", "a"], [{ env: {} }]]) expect(() => validateBrief({ ...brief, mcp })).toThrow();
});

test("inputs cannot follow a symlink outside the project", () => {
  const project = directory();
  const external = directory();
  const workspace = directory();
  writeFileSync(join(external, "private.md"), "not an approved project input");
  symlinkSync(join(external, "private.md"), join(project, "source.md"));
  expect(() => copyInputs(project, workspace, ["source.md"])).toThrow();
});


test("a candidate whose tree no longer matches the recorded commit invalidates its old decision", () => {
  const root = directory();
  writeFileSync(join(root, "README.md"), "base\n");
  for (const args of [["init", "-b", "main"], ["add", "README.md"], ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "base"]]) {
    const committed = Bun.spawnSync(["/usr/bin/git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (committed.exitCode) throw new Error(committed.stderr.toString() || committed.stdout.toString());
  }
  const git = (...argv: string[]) => Bun.spawnSync(["/usr/bin/git", "-C", root, ...argv], { stdout: "pipe", stderr: "pipe" });
  const sha = git("rev-parse", "HEAD").stdout.toString().trim();
  const tree = git("rev-parse", `${sha}^{tree}`).stdout.toString().trim();
  const run: Run = { version: 1, id: "test", project: root, approval: "approved test", approvedAt: "2026-10-14", trial: true, models, packetDigest: "packet", inputs: { digest: "packet", files: [] }, host: "test", socket: "test", token: "test", phase: "complete", attempt: 0, candidateSha: sha, candidateTree: tree, git: { id: "test", branch: "caissa/test/integration", path: root, startSha: sha, baseSha: sha, baseBranch: "main", sourceStatus: "" }, verdict: "PASS", updatedAt: "2026-10-14" };
  assertCandidate(run);
  const otherTree = git("rev-parse", "HEAD^{tree}", "HEAD~0").stdout.toString().trim();
  expect(() => assertCandidate({ ...run, candidateTree: otherTree === tree ? "0".repeat(40) : otherTree })).toThrow();
});

test("arbiter accepts extra keys and empty evidence, and PASS with a failed criterion is FAIL", () => {
  const review = { candidate: "digest", verdict: "PASS", criteria: [{ id: "facts", passed: true, evidence: "summary.md preserves the source decision" }, { id: "scope", passed: true, evidence: "Unknown deadline stays explicitly unknown" }] };
  expect(validateReview(review, brief, "digest").verdict).toBe("PASS");
  expect(() => validateReview(review, brief, "changed-digest")).toThrow();
  expect(() => validateReview({ ...review, criteria: review.criteria.slice(0, 1) }, brief, "digest")).toThrow();
  expect(() => validateReview({ ...review, criteria: [review.criteria[0], review.criteria[0]] }, brief, "digest")).toThrow();
  expect(validateReview({ ...review, note: "extra", criteria: [{ ...review.criteria[0], evidence: "", extra: 1 }, review.criteria[1]] }, brief, "digest").criteria[0]?.evidence).toBe("");
  expect(validateReview({ ...review, criteria: [{ ...review.criteria[0], passed: false }, review.criteria[1]] }, brief, "digest").verdict).toBe("FAIL");
});

// S-17, S-18 client-app 2026-10-26: the worker edited capabilities.tsv and glossary.md, so the maps epilogue refused them as candidate delta.
test("a new brief leaves context/map and context/domain to the pawn; an approved brief still loads", () => {
  const proven = { ...brief, acceptance: [{ id: "facts", requirement: "Facts kept", files: ["summary.md"] }] };
  expect(requireProof(validateBrief(proven)).outputs).toEqual(["summary.md"]);
  const mapped = { ...proven, outputs: ["summary.md", "context/map/capabilities.tsv"] };
  expect(() => requireProof(validateBrief(mapped))).toThrow("Mapy w briefie: context/map/capabilities.tsv. Usuń je z outputs i z files kryteriów");
  expect(() => requireProof(validateBrief({ ...proven, acceptance: [{ id: "facts", requirement: "Glossary", files: ["context/domain/glossary.md"] }] }))).toThrow("Mapy w briefie: context/domain/glossary.md.");
  expect(() => requireProof(validateBrief({ ...proven, outputs: ["context/map"] }))).toThrow("Mapy w briefie: context/map.");
  expect(requireProof(validateBrief({ ...proven, outputs: ["context/mapping.md"] })).outputs).toEqual(["context/mapping.md"]);
  expect(validateBrief(mapped).outputs).toEqual(mapped.outputs);
});

// A 10x plan split across jobs: only the last job archives; a job before it says "tenX": "partial" (holidays-as-sunday, client-app 2026-10-25).
test("a partial 10x job keeps the change implementing and may not archive it", () => {
  const plan = "context/changes/demo/plan.md";
  const partialDocs = { id: "docs", requirement: "W ## Progress fazy 1–4 odhaczone z SHA, change.md ma status: implementing i updated.", files: [plan, "context/changes/demo/change.md"] };
  const fullDocs = { id: "docs", requirement: "Progress z SHA, change.md archived, git mv do context/archive/2026-10-25-demo/", files: ["context/archive/2026-10-25-demo/change.md"] };
  const tenX = { ...brief, inputs: [plan], outputs: ["src", "context/changes/demo"], acceptance: [...brief.acceptance, partialDocs], tenX: "partial" };
  expect(validateBrief(tenX).tenX).toBe("partial");
  expect(validateBrief({ ...tenX, acceptance: [...brief.acceptance, fullDocs], outputs: ["src", "context/changes/demo", "context/archive/2026-10-25-demo"], tenX: undefined }).tenX).toBeUndefined();
  expect(() => validateBrief({ ...tenX, outputs: [...tenX.outputs, "context/archive/2026-10-25-demo"] })).toThrow("\"tenX\": \"partial\" nie archiwizuje zmiany");
  expect(() => validateBrief({ ...tenX, acceptance: [...brief.acceptance, { ...partialDocs, requirement: `${partialDocs.requirement} Folderu NIE przenosić do context/archive/.` }] })).toThrow("nie archiwizuje zmiany");
  expect(() => validateBrief({ ...tenX, acceptance: [...brief.acceptance, { ...partialDocs, files: ["context/archive/2026-10-25-demo/change.md"] }] })).toThrow("nie archiwizuje zmiany");
  // Without an explicit docs criterion, validateBrief auto-appends one (instead of refusing) for both full and partial 10x plans,
  // with files: [plan] so it satisfies requireProof and stays idempotent on re-validation.
  const provenAcceptance = brief.acceptance.map((row) => ({ ...row, files: ["summary.md"] }));
  const fullAuto = validateBrief({ ...tenX, acceptance: provenAcceptance, tenX: undefined });
  expect(fullAuto.acceptance.at(-1)).toEqual({ id: "tenx-docs-auto", requirement: tenXDocsCriterion, files: [plan] });
  expect(hasAutoTenXDocs(fullAuto)).toBe(true);
  expect(requireProof(fullAuto).acceptance).toEqual(fullAuto.acceptance);
  expect(validateBrief(fullAuto).acceptance).toEqual(fullAuto.acceptance);
  expect(provenAcceptance).toHaveLength(brief.acceptance.length);

  const partialAuto = validateBrief({ ...tenX, acceptance: provenAcceptance });
  expect(partialAuto.acceptance.at(-1)).toEqual({ id: "tenx-docs-auto", requirement: tenXPartialCriterion, files: [plan] });
  expect(hasAutoTenXDocs(partialAuto)).toBe(true);
  expect(requireProof(partialAuto).acceptance).toEqual(partialAuto.acceptance);
  expect(validateBrief(partialAuto).acceptance).toEqual(partialAuto.acceptance);

  // When a full 10x brief only has a partial docs criterion (missing context/archive), it auto-appends the full criterion.
  const upgraded = validateBrief({ ...tenX, tenX: undefined });
  expect(upgraded.acceptance.at(-1)).toEqual({ id: "tenx-docs-auto", requirement: tenXDocsCriterion, files: [plan] });
  expect(hasAutoTenXDocs(upgraded)).toBe(true);

  // Existing explicit docs criterion is kept untouched; colliding id "tenx-docs" gets "tenx-docs-auto".
  expect(hasAutoTenXDocs(validateBrief(tenX))).toBe(false);
  const collided = validateBrief({ ...tenX, acceptance: [{ id: "tenx-docs", requirement: "Incomplete note", files: ["summary.md"] }], tenX: undefined });
  expect(collided.acceptance.at(-1)).toEqual({ id: "tenx-docs-auto", requirement: tenXDocsCriterion, files: [plan] });
  expect(hasAutoTenXDocs(collided)).toBe(true);
  // A king who copies the canonical text under the id "tenx-docs" wrote it by hand: no auto warning.
  const handWritten = validateBrief({ ...tenX, acceptance: [...provenAcceptance, { id: "tenx-docs", requirement: tenXDocsCriterion, files: [plan] }], tenX: undefined });
  expect(handWritten.acceptance.at(-1)!.id).toBe("tenx-docs");
  expect(hasAutoTenXDocs(handWritten)).toBe(false);

  expect(() => validateBrief({ ...tenX, tenX: "first" })).toThrow("tenX must be");
  expect(() => validateBrief({ ...brief, acceptance: [...brief.acceptance, partialDocs], tenX: "partial" })).toThrow("wymaga planu 10x");
});

// client-app 2026-11-03: --from after a job that ran 10x-archive died twice on a bare ENOENT for context/changes/<id>/plan.md.
test("a brief input archived by 10x maps to its single archive copy; none or several is a Polish refusal", () => {
  const root = directory();
  const put = (path: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), "x\n"); };
  put("source.md");
  put("context/archive/2026-11-02-steps/plan.md");
  put("context/archive/2026-11-03-interview-model-steps/plan.md");
  const old = "context/changes/interview-model-steps/plan.md", archived = "context/archive/2026-11-03-interview-model-steps/plan.md";
  const stale: Brief = { ...brief, context: `Plan: ${old}`, inputs: ["source.md", old], acceptance: [...brief.acceptance, { id: "plan", requirement: `Zgodnie z ${old}`, files: [old] }] };
  const { brief: mapped, warnings } = archivedInputs(root, stale);
  expect(mapped.inputs).toEqual(["source.md", archived]);
  expect(mapped.context).toBe(`Plan: ${archived}`);
  expect(mapped.acceptance.at(-1)).toEqual({ id: "plan", requirement: `Zgodnie z ${archived}`, files: [archived] });
  expect(warnings).toEqual([`Ostrzeżenie: ścieżka briefu ${old} nie istnieje na bazie, więc job bierze ją z archiwum 10x: ${archived}.`]);
  expect(stale.inputs).toEqual(["source.md", old]);
  expect(archivedInputs(root, brief)).toEqual({ brief, warnings: [] });
  expect(() => archivedInputs(root, { ...brief, inputs: ["context/changes/other/plan.md"] })).toThrow("ścieżka briefu context/changes/other/plan.md (inputs) nie istnieje na bazie joba. Popraw inputs");
  expect(() => archivedInputs(root, { ...brief, inputs: ["missing.md"] })).toThrow("ścieżka briefu missing.md (inputs) nie istnieje na bazie joba");
  put("context/archive/2026-11-04-interview-model-steps/plan.md");
  expect(() => archivedInputs(root, { ...brief, inputs: [old] })).toThrow("archiwum 10x ma ją w kilku miejscach: context/archive/2026-11-03-interview-model-steps/plan.md, context/archive/2026-11-04-interview-model-steps/plan.md");
});
