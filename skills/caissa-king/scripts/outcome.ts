import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WorkState } from "./work.ts";
import { covers, isSecretEnvPath, object, portable, saveJSON, text, timeoutMs, defaultTimeouts, validateTimeouts } from "./shared.ts";
import type { Timeouts } from "./shared.ts";
import { writeMap } from "./mapa.ts";
import { assertCommit } from "./workspace.ts";
import type { GitWorkspace, GitBase } from "./workspace.ts";
import modelCatalog from "../models.json";
import type { ExitReason } from "./exits.ts";

export const allowedWorkerTools: readonly string[] = ["browser"];

export type Brief = {
  goal: string;
  context: string;
  constraints: string[];
  inputs: string[];
  outputs: string[];
  acceptance: { id: string; requirement: string; checks?: string[]; screens?: boolean; files?: string[] }[];
  checks: { name: string; argv: string[]; timeoutMs?: number; new?: boolean }[];
  timeouts?: Timeouts;
  tools?: string[];
  skills?: string[];
  mcp?: string[];
  setup?: { argv: string[]; timeoutMs?: number };
  generated?: { path: string; argv: string[]; timeoutMs?: number }[];
  preview?: { argv: string[]; paths?: string[]; schemes?: ("light" | "dark")[]; timeoutMs?: number; waitMs?: number; theme?: { storageKey: string; values?: { light?: string; dark?: string } }; auth?: { argv: string[]; timeoutMs?: number }; reset?: { argv: string[]; timeoutMs?: number }; source?: string };
  delivery?: { mode: "integrate" | "candidate-only" };
  maps?: "full";
  tenX?: "partial";
};
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
export type Thinking = (typeof thinkingLevels)[number];
export type Model = { client: "omp" | "claude" | "agy"; model: string; timeoutMs?: number; prewalkInto?: string; thinking?: Thinking; fallback?: Model };
export type Models = { queen: Model; worker: Model; arbiter: Model; maps?: Model; docs?: Model };
export type Manifest = { digest: string; files: { path: string; sha256: string }[] };
export type Review = { candidate: string; verdict: "PASS" | "FAIL"; criteria: { id: string; passed: boolean; evidence: string; briefDefect?: string }[] };
type Metrics = {
  startedAt: string; totalMs: number; rounds: number;
  stages: { setupColdMs: number; setupWarmMs: number; queenMs: number; workerMs: number; checksMs: number; arbiterMs: number; catchupMs: number; landMs: number; mapsMs?: number };
  usage: { role: string; attempt: number; inputTokens: number | null; outputTokens: number | null; costUsd: number | null }[];
  // Full runs of a brief check's main command found in the omp worker log (S-32/S-35, 2026-10-30).
  workerFullChecks?: { task: string; attempt: number; check: string; command: string; count: number }[];
};
export type CheckLimit = { briefMs: number; baselineMs: number; effectiveMs: number };
export type Run = {
  version: 1;
  id: string;
  project: string;
  approval: string;
  briefSource?: string;
  requiresDecision?: boolean;
  reason?: ExitReason;
  warnings?: string[];
  // Q23: check limit raised from the baseline on the target HEAD (key = index in brief.checks); read by checks, the base re-run and the worker prompt.
  checkLimits?: Record<number, CheckLimit>;
  herdrWorkspace?: string;
  approvedAt: string;
  trial: boolean;
  models: Models;
  packetDigest: string;
  inputs: Manifest;
  host: string;
  socket: string;
  token: string;
  pane?: string;
  terminal?: string;
  kingPane?: string;
  controller?: number;
  controllerStart?: string;
  // Set only when submitController threw and left no PID. Resume accepts it solely with an idle pane.
  launchFailed?: boolean;
  claims?: { token: string; controller?: number; resumedAt: string }[];
  predecessor?: string;
  resumePhase?: Run["phase"];
  correction?: string;
  correctionTasks?: string[];
  integrationStart?: string;
  modelStarted?: boolean;
  retryable?: boolean;
  gitBase?: GitBase;
  git?: GitWorkspace;
  candidateSha?: string;
  candidateTree?: string;
  outOfScope?: string[];
  mode?: "integrate" | "candidate-only";
  targetBranch?: string;
  expectedHead?: string;
  landedSha?: string;
  appliedCommit?: string;
  evaluationRevision?: number;
  // holidays-manual (client-app, 2026-10-25): one re-evaluation of the same candidate with a corrected preview, without a new approval.
  previewFix?: { attempt: number; from: string; preview: NonNullable<Brief["preview"]>; delta: string; briefDefects: string[]; at: string; evaluated: boolean };
  targetConflict?: { target: string; paths: string[]; owners: string[]; command: string; scope?: string[] };
  adoptedSha?: string;
  // Environment slot (CAISSA_SLOT), kept across resume: the job's worktrees were set up for it.
  slot?: number;
  checkouts?: string[];
  checkTemporary?: string; // Q18: caissa-check-* of the checks in progress; left behind only by a controller killed during checks
  maps?: { candidate: string; mode: "full" | "incremental"; sha?: string; problem?: string; dirty?: string[] };
  metrics?: Metrics;
  phase: "dispatching" | "queued" | "setup" | "queen" | "worker" | "integration" | "catchup" | "checks" | "arbiter" | "land" | "complete" | "triage" | "blocked";
  attempt: number;
  work?: WorkState;
  candidatePath?: string;
  verdict?: "PASS" | "FAIL";
  redChecks?: string[];
  problem?: string;
  closed?: boolean;
  updatedAt: string;
};


export function safePath(value: unknown): string {
  if (!text(value) || isAbsolute(value) || value.includes("\\") || value.includes("\0") || value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Expected a relative artifact path without traversal: ${JSON.stringify(value)}`);
  }
  return value;
}
function pathAliases(paths: string[], nested: boolean): boolean {
  const keys = paths.map(portable);
  if (new Set(keys).size !== keys.length) return true;
  return nested && keys.some((path, index) => keys.some((other, otherIndex) => otherIndex > index && (covers(path, other) || covers(other, path))));
}

export function validateWorkerAddons(value: Record<string, unknown>): void {
  if (value.mcp !== undefined) {
    if (!Array.isArray(value.mcp) || !value.mcp.every(text)) throw new Error("Brief mcp must be a string[] of server names.");
    if (new Set(value.mcp).size !== value.mcp.length) throw new Error("Brief mcp must be unique.");
  }
  if (value.skills !== undefined) {
    if (!Array.isArray(value.skills) || !value.skills.every((skill) => typeof skill === "string" && /^(?:agent-control:)?[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill))) throw new Error("Brief skills must be a string[] of skill names.");
    if (new Set(["skrypty", ...value.skills]).size !== value.skills.length + 1) throw new Error("Brief skills must be unique, including base skrypty.");
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools) || !value.tools.every((tool) => typeof tool === "string" && allowedWorkerTools.includes(tool))) throw new Error(`Brief tools must be a string[] containing only: ${allowedWorkerTools.join(", ")}.`);
    if (new Set(value.tools).size !== value.tools.length) throw new Error("Brief tools must be unique.");
  }
}
// Roadmap only when the change has a slice there, so it is not a required term (client-app-test 2026-10-25: queen retry on an unassignable roadmap.md).
const tenXDocsTerms = ["Progress", "change.md", "context/archive"];
export const tenXDocsCriterion = "Progress bez gołych [ ]: każdy krok [x] z SHA commitów albo przemianowany na „pominięte: <powód, np. pokryte przez check X, zrzut Y, wymaga człowieka>” i odhaczony, change.md archived, git mv folderu do context/archive/, a gdy Change ID ma slice w roadmap.md: slice done";
// A plan split across jobs: only the last one archives, so a job before it says "tenX": "partial" instead of a text workaround (holidays-as-sunday, client-app 2026-10-25).
const tenXPartialTerms = ["Progress", "change.md", "implementing"];
export const tenXPartialCriterion = "\"tenX\": \"partial\" w briefie, Progress z SHA commitów zrobionych faz (krok tych faz bez commitu: „pominięte: <powód>” i odhaczony), change.md status: implementing i updated, bez archiwizacji folderu zmiany (archiwizuje ostatni job planu)";
// The controller's own criterion has an id the king does not write, so a hand-copied "tenx-docs" row raises no warning.
const autoTenXId = /^tenx-docs-auto(?:-\d+)?$/;
export function hasAutoTenXDocs(brief: Brief): boolean {
  return brief.acceptance.some((row) => autoTenXId.test(row.id) && (row.requirement === tenXDocsCriterion || row.requirement === tenXPartialCriterion));
}
const archived = (path: string) => /^context\/archive(\/|$)/.test(path);
export function assertMapsDelivery(brief: Pick<Brief, "maps" | "delivery">): void {
  if (brief.maps && brief.delivery?.mode === "candidate-only") throw new Error("Brief maps: \"full\" wymaga lądowania: candidate-only nie uruchamia epilogu map. Usuń maps albo candidate-only.");
}
export function validateBrief(value: unknown): Brief {
  if (!object(value) || !text(value.goal) || !text(value.context)) throw new Error("Brief requires goal and context.");
  validateWorkerAddons(value);
  for (const key of ["inputs", "outputs", "constraints"] as const) {
    if (!Array.isArray(value[key]) || !value[key].every(text)) throw new Error(`Brief requires ${key}: string[].`);
  }
  const outputs = (value.outputs as string[]).map(safePath);
  const inputs = (value.inputs as string[]).map(safePath);
  if (!outputs.length || new Set(outputs).size !== outputs.length || new Set(inputs).size !== inputs.length || pathAliases(outputs, false) || pathAliases(inputs, true)) throw new Error("Outputs must be nonempty; paths must be unique.");
  if (!Array.isArray(value.acceptance) || !value.acceptance.length || !value.acceptance.every((row) => object(row) && text(row.id) && text(row.requirement))) {
    throw new Error("Brief requires explicit acceptance criteria with id and requirement.");
  }
  const acceptance = value.acceptance as Brief["acceptance"];
  if (new Set(acceptance.map((row) => row.id)).size !== acceptance.length) throw new Error("Acceptance IDs must be unique.");
  if (!Array.isArray(value.checks) || !value.checks.every((row) => object(row) && text(row.name) && Array.isArray(row.argv) && row.argv.length && row.argv.every(text) && [undefined, true, false].includes(row.new as boolean | undefined))) {
    throw new Error("Checks must be an array of named argv commands (empty is valid for non-command criteria).");
  }
  for (const check of value.checks as Brief["checks"]) timeoutMs(check.timeoutMs, defaultTimeouts.checkMs);
  // A criterion that needs executed evidence names the checks giving it; a missing check makes it unpassable (S-03 client-app, twice on 2026-10-22).
  const names = (value.checks as Brief["checks"]).map((check) => check.name);
  for (const row of acceptance) {
    if (row.checks === undefined) continue;
    if (!Array.isArray(row.checks) || !row.checks.length || !row.checks.every(text)) throw new Error(`Kryterium ${row.id}: checks musi być niepustą listą nazw checków.`);
    const missing = row.checks.filter((name) => !names.includes(name));
    if (missing.length) throw new Error(`Kryterium ${row.id} wskazuje checki, których nie ma w briefie: ${missing.join(", ")}. Dodaj je do checks albo popraw nazwy (są: ${names.join(", ") || "brak"}).`);
  }
  for (const row of acceptance) {
    if (row.screens !== undefined && typeof row.screens !== "boolean") throw new Error(`Kryterium ${row.id}: screens to true albo false.`);
    if (row.screens && !(Array.isArray(value.tools) && value.tools.includes("browser")) && value.preview === undefined) throw new Error(`Kryterium ${row.id}: screens: true wymaga joba z browser albo preview (zrzuty kontrolera).`);
    if (row.files !== undefined && (!Array.isArray(row.files) || !row.files.length || !row.files.every(text))) throw new Error(`Kryterium ${row.id}: files musi być niepustą listą ścieżek.`);
    row.files?.forEach(safePath);
  }
  // T123: with a 10x plan the job closes its own change documentation; without the criterion the arbiter never checks it (client-app: 31 jobs, every change.md left planned).
  const plan = inputs.find((path) => /(^|\/)context\/changes\/[^/]+\/plan\.md$/.test(path));
  if (value.tenX !== undefined && value.tenX !== "partial") throw new Error("Brief tenX must be \"partial\" (job przed ostatnim jobem planu 10x) or absent.");
  const partial = value.tenX === "partial";
  if (partial && !plan) throw new Error("Brief tenX: \"partial\" wymaga planu 10x (context/changes/<id>/plan.md) w inputs.");
  if (partial && (outputs.some(archived) || acceptance.some((row) => row.requirement.includes("context/archive") || row.files?.some(archived)))) {
    throw new Error("Odmowa przed modelami: brief z \"tenX\": \"partial\" nie archiwizuje zmiany, a ma context/archive w outputs albo w kryterium. Usuń archiwum (zrobi je ostatni job planu) albo usuń tenX, gdy to ostatni job.");
  }
  let resolvedAcceptance = acceptance;
  if (plan && !acceptance.some((row) => (partial ? tenXPartialTerms : tenXDocsTerms).every((term) => row.requirement.includes(term)))) {
    const existingIds = new Set(acceptance.map((row) => row.id));
    let id = "tenx-docs-auto";
    for (let suffix = 2; existingIds.has(id); suffix++) id = `tenx-docs-auto-${suffix}`;
    resolvedAcceptance = [...acceptance, { id, requirement: partial ? tenXPartialCriterion : tenXDocsCriterion, files: [plan] }];
  }
  const timeouts = validateTimeouts(value.timeouts);
  let setup: Brief["setup"];
  if (value.setup !== undefined) {
    if (!object(value.setup) || !Array.isArray(value.setup.argv) || !value.setup.argv.length || !value.setup.argv.every(text)) throw new Error("Setup requires a nonempty argv.");
    timeoutMs(value.setup.timeoutMs, defaultTimeouts.checkMs);
    setup = { argv: value.setup.argv, ...(value.setup.timeoutMs === undefined ? {} : { timeoutMs: value.setup.timeoutMs as number }) };
  }
  let generated: Brief["generated"];
  if (value.generated !== undefined) {
    if (!Array.isArray(value.generated) || !value.generated.length || !value.generated.every((row) => object(row) && text(row.path) && Array.isArray(row.argv) && row.argv.length && row.argv.every(text))) throw new Error("generated musi być niepustą listą {path, argv, timeoutMs?} z niepustym argv.");
    generated = (value.generated as NonNullable<Brief["generated"]>).map((row) => {
      const path = safePath(row.path);
      if (!outputs.some((output) => covers(output, path))) throw new Error(`generated: ${path} musi być w outputs briefu.`);
      timeoutMs(row.timeoutMs, defaultTimeouts.checkMs);
      return { path, argv: row.argv, ...(row.timeoutMs === undefined ? {} : { timeoutMs: row.timeoutMs }) };
    });
    if (new Set(generated.map((row) => row.path)).size !== generated.length) throw new Error("generated: ścieżki muszą być unikalne.");
  }
  const preview = value.preview === undefined ? undefined : validatePreview(value.preview);
  if (value.maps !== undefined && value.maps !== "full") throw new Error("Brief maps must be \"full\" (full map rebuild at milestone close) or absent.");
  assertMapsDelivery(value as Pick<Brief, "maps" | "delivery">);
  if (value.delivery !== undefined && (!object(value.delivery) || !["integrate", "candidate-only"].includes(String(value.delivery.mode)))) throw new Error("Delivery mode must be integrate or candidate-only.");
  if ([...inputs, ...outputs].some((path) => path.split("/").some(isSecretEnvPath))) throw new Error("Environment files cannot be inputs or outputs.");
  return { goal: value.goal, context: value.context, constraints: value.constraints as string[], inputs, outputs, acceptance: resolvedAcceptance, checks: value.checks as Brief["checks"], ...(value.tools === undefined ? {} : { tools: value.tools as string[] }), ...(value.skills === undefined ? {} : { skills: value.skills as string[] }), ...(value.mcp === undefined ? {} : { mcp: value.mcp as string[] }), ...(timeouts ? { timeouts } : {}), ...(setup ? { setup } : {}), ...(generated ? { generated } : {}), ...(preview ? { preview } : {}), ...(value.delivery ? { delivery: value.delivery as Brief["delivery"] } : {}), ...(value.maps ? { maps: "full" as const } : {}), ...(partial ? { tenX: "partial" as const } : {}) };
}
// A new brief says how each criterion is proven (S-03 client-app, twice on 2026-10-22: a criterion without an executed check could never pass).
// Maps belong to the pawn after PASS: a worker's edit puts them in the candidate delta, which the epilogue may not touch (S-17, S-18 client-app 2026-10-26: "Mapy nieaktualne").
// Approved briefs of older jobs are not judged again.
const mapPath = (path: string) => /^context\/(map|domain)(\/|$)/.test(path);
export function requireProof(brief: Brief): Brief {
  const unproven = brief.acceptance.filter((row) => !row.checks && !row.screens && !row.files).map((row) => row.id);
  if (unproven.length) throw new Error(`Kryteria bez dowodu: ${unproven.join(", ")}. Każde kryterium mówi, czym je udowodnić: checks (nazwy checków briefu), screens: true (zrzuty kontrolera) albo files (pliki, które arbiter przeczyta).`);
  const maps = [...brief.outputs, ...brief.acceptance.flatMap((row) => row.files ?? [])].filter(mapPath);
  if (maps.length) throw new Error(`Mapy w briefie: ${[...new Set(maps)].join(", ")}. Usuń je z outputs i z files kryteriów: context/map/ i context/domain/ aktualizuje pion Caissy po PASS, a ścieżki zmienione przez job są dla niego zablokowane.`);
  return brief;
}
// Shared by brief.preview and the repo's caissa-preview.json.
export function validatePreview(preview: unknown): NonNullable<Brief["preview"]> {
  if (!object(preview) || !Array.isArray(preview.argv) || !preview.argv.length || !preview.argv.every(text)) throw new Error("Preview requires a nonempty argv.");
  if (preview.paths !== undefined && (!Array.isArray(preview.paths) || !preview.paths.every((path) => text(path) && path.startsWith("/")))) throw new Error("Preview paths must start with /.");
  // T102 S-03 client-app: a dark-only app gave six "light" screenshots that were dark duplicates.
  if (preview.schemes !== undefined && (!Array.isArray(preview.schemes) || !preview.schemes.length || !preview.schemes.every((scheme) => scheme === "light" || scheme === "dark") || new Set(preview.schemes).size !== preview.schemes.length)) throw new Error("Preview schemes must be a nonempty list of distinct light/dark.");
  timeoutMs(preview.timeoutMs, defaultTimeouts.checkMs);
  // brand-board ui-audit 2026-11-02: an SPA fetches its data after `load`, so the screenshot showed an empty workspace.
  if (preview.waitMs !== undefined && (typeof preview.waitMs !== "number" || !Number.isInteger(preview.waitMs) || preview.waitMs < 0 || preview.waitMs > 30000)) throw new Error("Preview waitMs must be an integer 0–30000.");
  // S-42 client-app: the app takes its theme only from localStorage, so `--color-scheme light` still screenshotted the dark theme.
  const theme = preview.theme;
  if (theme !== undefined && (!object(theme) || !text(theme.storageKey) || (theme.values !== undefined && (!object(theme.values) || !Object.entries(theme.values).every(([key, value]) => (key === "light" || key === "dark") && text(value)))))) throw new Error("Preview theme requires a nonempty storageKey and optional values {light?, dark?} as nonempty strings.");
  const auth = preview.auth;
  if (auth !== undefined && (!object(auth) || !Array.isArray(auth.argv) || !auth.argv.length || !auth.argv.every(text))) throw new Error("Preview auth requires a nonempty argv.");
  if (object(auth)) timeoutMs(auth.timeoutMs, defaultTimeouts.checkMs);
  const reset = preview.reset;
  if (reset !== undefined && (!object(reset) || !Array.isArray(reset.argv) || !reset.argv.length || !reset.argv.every(text))) throw new Error("Preview reset requires a nonempty argv.");
  if (object(reset)) timeoutMs(reset.timeoutMs, defaultTimeouts.checkMs);
  return preview as NonNullable<Brief["preview"]>;
}

type ModelPolicy = { trial: boolean; nativeAlias?: string };
// client: a provider reachable only through its own native CLI (agy: Antigravity terms forbid its OAuth in omp, 2026-12-05).
type ProviderPolicy = { family: string; client?: string; models: Record<string, ModelPolicy> };
const providers: Record<string, ProviderPolicy> = modelCatalog;

export function modelSelection(model: Pick<Model, "client" | "model">): { provider: string; family: string; policy: ModelPolicy; selector: string } {
  if (model.client === "omp") {
    const [provider, id, extra] = model.model.split("/");
    const entry = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    const policy = id && extra === undefined && entry && Object.hasOwn(entry.models, id) ? entry.models[id] : undefined;
    if (entry && !entry.client && policy) return { provider, family: entry.family, policy, selector: model.model };
  } else if (model.client === "agy") {
    for (const [provider, entry] of Object.entries(providers)) {
      if (entry.client === "agy" && Object.hasOwn(entry.models, model.model)) return { provider, family: entry.family, policy: entry.models[model.model]!, selector: `${provider}/${model.model}` };
    }
  } else if (model.client === "claude") {
    for (const [provider, entry] of Object.entries(providers)) {
      for (const [id, policy] of Object.entries(entry.models)) {
        if (entry.family === "claude" && (model.model === id || model.model === policy.nativeAlias)) return { provider, family: entry.family, policy, selector: `${provider}/${id}` };
      }
    }
  }
  throw new Error(`Model is not allowed: ${model.client}/${model.model}. Choose an explicit selector from caissa-king/models.json; no fallback.`);
}

export function modelFamily(model: Model): string {
  return modelSelection(model).family;
}

// Every family a role may run on: its model, prewalk target and fallbacks.
const modelFamilies = (model: Model): string[] => [modelFamily(model), ...(model.prewalkInto ? [modelFamily({ client: "omp", model: model.prewalkInto })] : []), ...(model.fallback ? modelFamilies(model.fallback) : [])];

export function validateStageModel(value: unknown, role: string, trial: boolean, writable = false): Model {
  if (!object(value) || (value.client !== "omp" && value.client !== "claude" && value.client !== "agy") || !text(value.model)) throw new Error(`Missing explicit model for ${role}.`);
  const model = value as Model;
  const selection = modelSelection(model);
  if (value.thinking !== undefined) {
    if (model.client !== "omp") throw new Error(`thinking is rejected for native ${model.client} client on ${role}; agy carries effort in the model id.`);
    if (typeof value.thinking !== "string" || !(thinkingLevels as readonly string[]).includes(value.thinking)) throw new Error(`thinking for ${role} must be one of: ${thinkingLevels.join(", ")}.`);
  }
  timeoutMs(model.timeoutMs, defaultTimeouts.agentMs);
  // 2026-12-05 (gracz): agy starts in roles without write only; the worker path (skills, MCP, report tools, check guard) is omp/claude.
  if (model.client === "agy" && writable) throw new Error(`agy (Gemini) runs only read-only roles (arbiter, sage, queen), not ${role}.`);
  if (trial && !selection.policy.trial) throw new Error(`Astra, Opus, Mythos and Gemini Carbon are not permitted in trial runs: ${model.model}.`);
  if (model.prewalkInto !== undefined) {
    if (!writable || model.client !== "omp") throw new Error(`prewalkInto requires a writable OMP stage; ${role} is read-only or uses a native client.`);
    if (!text(model.prewalkInto)) throw new Error(`prewalkInto for ${role} must be an explicit allowed OMP selector.`);
    const target = modelSelection({ client: "omp", model: model.prewalkInto });
    if (trial && !target.policy.trial) throw new Error(`Astra, Opus and Mythos are not permitted as trial prewalk targets: ${model.prewalkInto}.`);
  }
  // Same client keeps brief tools, skills and MCP valid for the fallback; one level only.
  if (value.fallback !== undefined) {
    if (!object(value.fallback) || value.fallback.client !== model.client || value.fallback.fallback !== undefined) throw new Error(`fallback for ${role} must be one model with the same client, without its own fallback.`);
    validateStageModel(value.fallback, `${role} fallback`, trial, writable);
  }
  return model;
}

export function validateModels(value: unknown, trial: boolean): Models {
  if (!object(value)) throw new Error("Models must specify queen, worker and arbiter.");
  for (const role of ["queen", "worker", "arbiter"] as const) {
    validateStageModel(value[role], role, trial, role === "worker");
  }
  // Optional light roles (2026-10-30): maps for the map epilogue, docs for documentation-only tasks.
  for (const role of ["maps", "docs"] as const) if (value[role] !== undefined) validateStageModel(value[role], role, trial, true);
  const models = value as Models;
  // Same client keeps brief tools, skills and MCP valid for docs tasks, as for the fallback.
  if (models.docs && models.docs.client !== models.worker.client) throw new Error("docs must use the same client as worker.");
  // Either side may run on its fallback, so every worker family differs from every arbiter family.
  const arbiter = modelFamilies(models.arbiter);
  if ([models.worker, ...(models.docs ? [models.docs] : [])].flatMap(modelFamilies).some((family) => arbiter.includes(family))) throw new Error("Arbiter must use a different model family than the worker and docs, including their prewalk targets and fallbacks.");
  return models;
}

// Light roles the controller can settle itself (2026-11-02): maps and docs absent from models.json get Haiku, or Luna for docs when the arbiter runs claude.
// An explicit docs stays light (2026-11-10: seven client-app jobs raised docs to Sonnet); GLM Flash is the light model of the test fixtures.
const lightDocs = ["anthropic/claude-haiku-5-5", "openai-codex/gpt-6-luna", "zai/glm-5.3-flash"];
export function withLightRoles(models: Models): { models: Models; warning?: string } {
  const heavy = [models.docs, models.docs?.fallback].flatMap((model) => model ? [modelSelection(model).selector, ...(model.prewalkInto ? [model.prewalkInto] : [])] : []).find((selector) => !lightDocs.includes(selector));
  if (heavy) throw new Error(`Rola docs przyjmuje tylko lekki model (${lightDocs.join(", ")}), a plik modeli podaje ${heavy}; usuń docs z pliku modeli albo wpisz jeden z dozwolonych.`);
  const { client } = models.worker;
  const light = (provider: string, id: string): Model => ({ client, model: client === "omp" ? `${provider}/${id}` : providers[provider].models[id].nativeAlias! });
  const haiku = light("anthropic", "claude-haiku-5-5");
  const arbiter = modelFamilies(models.arbiter);
  const docs = !arbiter.includes("claude") ? haiku : client === "omp" && !arbiter.includes("openai") ? light("openai-codex", "gpt-6-luna") : undefined;
  const resolved = models.docs ?? docs;
  return {
    models: { ...models, maps: models.maps ?? haiku, ...(resolved && { docs: resolved }) },
    warning: resolved ? undefined : `Rola docs bez lekkiego modelu: rodziny arbitra (${arbiter.join(", ")}) wykluczają Haiku (claude) i Lunę (openai, tylko na omp), więc zadania dokumentacji idą na modelu workera.`,
  };
}

export function manifest(root: string): Manifest {
  const files: Manifest["files"] = [];
  function walk(directory: string) {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`Symlink is not an isolated artifact: ${path}`);
      if (info.isDirectory()) walk(path);
      else if (info.isFile()) files.push({ path: relative(root, path).split(sep).join("/"), sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
      else throw new Error(`Non-file artifact: ${path}`);
    }
  }
  walk(root);
  return { files, digest: createHash("sha256").update(JSON.stringify(files)).digest("hex") };
}

// client-app 2026-11-03 (interview-model-steps-revised → r3): the predecessor ran 10x-archive, so brief inputs under context/changes/<id>/
// vanished from the base and deliver died on a bare ENOENT twice; the king rewrote the brief with jq. The controller knows the archive, so it maps.
export function archivedInputs(root: string, brief: Brief): { brief: Brief; warnings: string[] } {
  const present = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
  const moved = new Map<string, string>(), warnings: string[] = [];
  for (const input of brief.inputs) {
    if (present(join(root, input))) continue;
    const change = /^context\/changes\/([^/]+)\/(.*)$/.exec(input);
    const archive = join(root, "context/archive");
    const candidates = !change || !present(archive) ? [] : readdirSync(archive).sort()
      .filter((name) => /^\d{4}-\d{2}-\d{2}-/.test(name) && name.slice(11) === change[1])
      .map((name) => `context/archive/${name}/${change[2]}`).filter((path) => present(join(root, path)));
    if (candidates.length !== 1) throw new Error(`Odmowa przed modelami: ścieżka briefu ${input} (inputs) nie istnieje na bazie joba${candidates.length ? `, a archiwum 10x ma ją w kilku miejscach: ${candidates.join(", ")}` : ""}. Popraw inputs w briefie i ponów deliver.`);
    moved.set(input, candidates[0]!);
    warnings.push(`Ostrzeżenie: ścieżka briefu ${input} nie istnieje na bazie, więc job bierze ją z archiwum 10x: ${candidates[0]}.`);
  }
  if (!moved.size) return { brief, warnings };
  const swap = (text: string) => [...moved].reduce((value, [from, to]) => value.replaceAll(from, to), text);
  const mapped: Brief = { ...brief, goal: swap(brief.goal), context: swap(brief.context), constraints: brief.constraints.map(swap), inputs: brief.inputs.map((path) => moved.get(path) ?? path),
    acceptance: brief.acceptance.map((row) => ({ ...row, requirement: swap(row.requirement), ...(row.files ? { files: row.files.map(swap) } : {}) })) };
  validateBrief(mapped); // Execution validates the approved brief again; refuse here, before models.
  return { brief: mapped, warnings };
}

export function copyInputs(project: string, destination: string, paths: string[]) {
  for (const path of paths) {
    const source = join(project, safePath(path));
    const real = realpathSync(source);
    if (real !== resolve(source) || !real.startsWith(project + sep) || !lstatSync(source).isFile()) throw new Error(`Input must be an explicit regular file inside the project: ${path}`);
    const target = join(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}


export function validateReview(value: unknown, brief: Brief, digest: string): Review {
  if (!object(value) || value.candidate !== digest || !["PASS", "FAIL"].includes(String(value.verdict)) || !Array.isArray(value.criteria)) throw new Error("Arbiter report is invalid or refers to a different candidate.");
  const expected = new Set(brief.acceptance.map((row) => row.id));
  const criteria: Review["criteria"] = [];
  for (const row of value.criteria) {
    if (!object(row) || !text(row.id) || !expected.delete(row.id) || typeof row.passed !== "boolean" || typeof row.evidence !== "string") throw new Error("Every acceptance criterion requires exactly one evidenced arbiter decision.");
    if (row.briefDefect !== undefined && (row.passed || !text(row.briefDefect))) throw new Error("briefDefect names, in one sentence, what the brief lacks for a failed criterion.");
    criteria.push({ id: row.id, passed: row.passed, evidence: row.evidence, ...(row.briefDefect ? { briefDefect: row.briefDefect } : {}) });
  }
  if (expected.size) throw new Error("Incomplete or contradictory arbiter decision.");
  const verdict = value.verdict === "PASS" && criteria.some((row) => !row.passed) ? "FAIL" : value.verdict as Review["verdict"];
  return { candidate: digest, verdict, criteria };
}

export function reviewDisposition(review: Review | undefined, checks: { exit: number }[], attempt: number): "complete" | "correct" | "triage" {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > 2) throw new Error("Only the initial attempt and two correction rounds are authorized.");
  if (review?.verdict === "PASS" && checks.every((check) => check.exit === 0)) return "complete";
  return attempt < 2 ? "correct" : "triage";
}

export function saveRun(directory: string, run: Run) {
  if (run.phase !== "blocked") run.resumePhase = run.phase;
  saveJSON(join(directory, "run.json"), run);
  writeMap(directory); // Każda zmiana fazy joba odrysowuje jego mapę.
}

export function loadRun(directory: string): Run {
  const value: unknown = JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
  if (!object(value) || value.version !== 1 || !text(value.id) || !text(value.project) || !text(value.packetDigest) || !text(value.token) || !text(value.host) || !text(value.socket) || !text(value.approval) || !Number.isInteger(value.attempt) || !["dispatching", "queued", "setup", "queen", "worker", "integration", "catchup", "checks", "arbiter", "land", "complete", "triage", "blocked"].includes(String(value.phase))) {
    throw new Error("Unsupported or incomplete run state; refusing to dispatch work.");
  }
  validateModels(value.models, value.trial === true);
  return value as Run;
}

export function assertPacket(directory: string, run: Run): Brief {
  if (manifest(join(directory, "approved")).digest !== run.packetDigest) throw new Error("Approved packet changed; a new approval is required.");
  const approvedModels = JSON.parse(readFileSync(join(directory, "approved/models.json"), "utf8"));
  if (JSON.stringify(approvedModels) !== JSON.stringify(run.models) || readFileSync(join(directory, "approved/approval.txt"), "utf8").trim() !== run.approval.trim() || manifest(join(directory, "approved/inputs")).digest !== run.inputs.digest) {
    throw new Error("Execution state no longer matches the approved models, approval or input snapshot.");
  }
  const brief = validateBrief(JSON.parse(readFileSync(join(directory, "approved/brief.json"), "utf8")));
  if (run.mode !== undefined && run.mode !== brief.delivery?.mode) throw new Error("Execution mode differs from the approved delivery mode.");
  return brief;
}

export function assertCandidate(run: Run) {
  if (!run.git || !run.candidateSha || !run.candidateTree) throw new Error("Missing committed candidate.");
  assertCommit(run.project, run.candidateSha, run.candidateTree);
}
