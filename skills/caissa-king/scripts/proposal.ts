import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { manifest, modelFamily, requireProof, safePath, validateBrief, validateWorkerAddons, validateStageModel } from "./outcome.ts";
import type { Brief, Model } from "./outcome.ts";
import { object } from "./shared.ts";
import { jobStateRoot } from "./workspace.ts";

export type CounselModels = { king: Model; sage: Model; queen: Model };
export type Request = { id: string; project: string; intent: string; answers: string[]; feedback?: string[]; models: CounselModels; trial: boolean; snapshot: unknown };
export type Sage = { issues: { id: string; concern: string; consequence: string; suggestion: string }[] };
export type Proposal = {
  summary: string;
  facts: { kind: "observed" | "user" | "inference"; statement: string; source: string | null; quote: string | null }[];
  preserve: string[];
  options: { id: string; description: string; benefits: string[]; costs: string[] }[];
  recommendation: { optionId: string; why: string };
  questions: { id: string; question: string; why: string; options: string[]; recommended: string | null }[];
  acceptance: Brief["acceptance"];
  sageResponses: { issueId: string; action: "adopted" | "rejected" | "needs-decision"; why: string; questionId: string | null }[];
  tools: { name: string; why: string }[];
  skills: { name: string; why: string }[];
  mcp: { name: string; why: string }[];
  brief: Brief | null;
};
export type ApprovedProposal = {
  digest: string;
  decisions: {
    preserve: Proposal["preserve"];
    sageResponses: (Proposal["sageResponses"][number] & { issue: Sage["issues"][number] })[];
    tools: Proposal["tools"];
    skills: Proposal["skills"];
    mcp: Proposal["mcp"];
  };
};

type Shape = { type?: string | string[]; properties?: Record<string, Shape>; required?: string[]; additionalProperties?: boolean; items?: Shape; minItems?: number; minLength?: number; enum?: string[]; anyOf?: Shape[] };
const text: Shape = { type: "string", minLength: 1 };
const optionalText: Shape = { anyOf: [text, { type: "null" }] };
function objectShape(properties: Record<string, Shape>, optional: string[] = []): Shape {
  return { type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false };
}
function list(items: Shape, minItems = 0): Shape {
  return { type: "array", items, minItems };
}
const pathText = { ...text, description: "Literal filesystem path only, without explanations, symbol names, line numbers or conditions." };
const proof = "Every criterion sets at least one of checks, screens, files.";
const criterionChecks = { ...list(text, 1), description: `Names of brief checks whose executed results prove this criterion; required when it needs executed evidence. ${proof}` };
const criterionScreens = { type: "boolean", description: `true when the controller's screenshots prove it (job with browser). ${proof}` };
const criterionFiles = { ...list(pathText, 1), description: `Files the arbiter reads to judge it. ${proof}` };
function proofText(row: Brief["acceptance"][number]): string {
  const parts = [...(row.checks ? [`checki ${row.checks.join(", ")}`] : []), ...(row.screens ? ["zrzuty kontrolera"] : []), ...(row.files ? [`pliki ${row.files.join(", ")}`] : [])];
  return parts.length ? ` (dowód: ${parts.join("; ")})` : "";
}
const criteria = list(objectShape({ id: text, requirement: text, checks: criterionChecks, screens: criterionScreens, files: criterionFiles }, ["checks", "screens", "files"]), 1);
const timeout: Shape = { type: "number" };
const newCheck = { type: "boolean", description: "true only for a check this job brings to life (a script or test it adds); every other check must already pass on the target HEAD." };
const briefShape = objectShape({
  goal: text, context: text, constraints: list(text), inputs: list(pathText), outputs: list(pathText, 1), acceptance: criteria,
  checks: list(objectShape({ name: text, argv: list(text, 1), timeoutMs: timeout, new: newCheck }, ["timeoutMs", "new"])),
  timeouts: objectShape({ agentMs: timeout, checkMs: timeout, siblingMs: timeout }, ["agentMs", "checkMs", "siblingMs"]),
  setup: objectShape({ argv: list(text, 1), timeoutMs: timeout }, ["timeoutMs"]),
  generated: list(objectShape({ path: pathText, argv: list(text, 1), timeoutMs: timeout }, ["timeoutMs"]), 1),
  preview: objectShape({ argv: list(text, 1), paths: list(text), schemes: list({ type: "string", enum: ["light", "dark"] }, 1), timeoutMs: timeout, waitMs: timeout, auth: objectShape({ argv: list(text, 1), timeoutMs: timeout }, ["timeoutMs"]), reset: objectShape({ argv: list(text, 1), timeoutMs: timeout }, ["timeoutMs"]) }, ["paths", "schemes", "timeoutMs", "waitMs", "auth", "reset"]),
  delivery: objectShape({ mode: { type: "string", enum: ["integrate", "candidate-only"] } }),
  maps: { type: "string", enum: ["full"] },
  tenX: { type: "string", enum: ["partial"] },
}, ["timeouts", "setup", "generated", "preview", "delivery", "maps", "tenX"]);
export const sageSchema = objectShape({ issues: list(objectShape({ id: text, concern: text, consequence: text, suggestion: text })) });
export const proposalSchema = objectShape({
  summary: text,
  facts: list({ anyOf: [
    objectShape({ kind: { type: "string", enum: ["observed", "user"] }, statement: text, source: text, quote: text }),
    { ...objectShape({ kind: { type: "string", enum: ["inference"] }, statement: text, source: { type: "null" }, quote: { type: "null" } }), required: ["kind", "statement"] },
  ] }, 1),
  preserve: list(text),
  options: list(objectShape({ id: text, description: text, benefits: list(text), costs: list(text) }), 2),
  recommendation: objectShape({ optionId: text, why: text }),
  questions: list(objectShape({ id: text, question: text, why: text, options: list(text, 2), recommended: optionalText }, ["recommended"])),
  acceptance: criteria,
  sageResponses: list(objectShape({ issueId: text, action: { type: "string", enum: ["adopted", "rejected", "needs-decision"] }, why: text, questionId: optionalText }, ["questionId"])),
  tools: list(objectShape({ name: text, why: text })),
  skills: list(objectShape({ name: text, why: text })),
  mcp: list(objectShape({ name: text, why: text })),
  brief: { anyOf: [briefShape, { type: "null" }] },
});

// Only the small schema vocabulary above is used; provider validation alone is not trusted.
function checkShape(value: unknown, shape: Shape, path = "report"): void {
  if (shape.anyOf) {
    for (const branch of shape.anyOf) { try { checkShape(value, branch, path); return; } catch {} }
    throw new Error(`${path}: does not match any allowed shape.`);
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (kind !== shape.type || (shape.enum && !shape.enum.includes(String(value)))) throw new Error(`${path}: invalid ${String(shape.type)} value.`);
  if (typeof value === "string" && value.trim().length < (shape.minLength ?? 0)) throw new Error(`${path}: empty text.`);
  if (Array.isArray(value)) {
    if (value.length < (shape.minItems ?? 0)) throw new Error(`${path}: insufficient items.`);
    value.forEach((item, index) => checkShape(item, shape.items!, `${path}[${index}]`));
  } else if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of shape.required ?? []) if (!(key in record)) throw new Error(`${path}: missing ${key}.`);
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(shape.properties!, key)) throw new Error(`${path}: unexpected ${key}.`);
      checkShape(record[key], shape.properties![key], `${path}.${key}`);
    }
  }
}

export function validateCounselModels(value: unknown, trial: boolean): CounselModels {
  if (!object(value)) throw new Error("Specify king, sage and queen models.");
  const result = {} as CounselModels;
  for (const role of ["king", "sage", "queen"] as const) {
    const model = validateStageModel(value[role], role, trial);
    result[role] = { client: model.client, model: model.model, ...(model.timeoutMs === undefined ? {} : { timeoutMs: model.timeoutMs }), ...(model.thinking === undefined ? {} : { thinking: model.thinking }) };
  }
  // The conversation king is native Claude, even when the read-only king stage uses OMP.
  if (modelFamily(result.sage) === "claude") console.warn("Warning: sage uses the claude family of the native conversation king; prefer a different family.");
  return result;
}

export function validateSage(value: unknown): Sage {
  checkShape(value, sageSchema);
  const sage = value as Sage;
  if (new Set(sage.issues.map((issue) => issue.id)).size !== sage.issues.length) throw new Error("Sage issue IDs must be unique.");
  return sage;
}

export function validateProposal(value: unknown, sage: Sage): Proposal {
  checkShape(value, proposalSchema);
  const proposal = value as Proposal;
  // Every problem at once, so one retry of the synthesis can fix them all (client-app-test 2026-10-25: round 1 failed twice, one error each).
  const errors: string[] = [];
  const fail = (message: string) => { errors.push(message); };
  const attempt = (check: () => void) => { try { check(); } catch (error) { fail(error instanceof Error ? error.message : String(error)); } };
  // Missing citation fields on an inference mean no evidence, never an invented citation.
  for (const fact of proposal.facts) if (fact.kind === "inference") { fact.source = null; fact.quote = null; }
  for (const question of proposal.questions) question.recommended ??= null;
  for (const rows of [proposal.options, proposal.questions, proposal.acceptance]) {
    if (new Set(rows.map((row) => row.id)).size !== rows.length) fail("Proposal IDs must be unique within each section.");
  }
  if (!proposal.options.some((option) => option.id === proposal.recommendation.optionId)) fail("Recommendation must identify an offered option.");
  for (const question of proposal.questions) if (question.recommended !== null && !question.options.includes(question.recommended)) fail("Question recommendation must be one of its options.");
  if (proposal.sageResponses.length !== sage.issues.length || new Set(proposal.sageResponses.map((row) => row.issueId)).size !== sage.issues.length) fail("Every sage issue requires exactly one response.");
  for (const response of proposal.sageResponses) {
    response.questionId ??= null;
    if (!sage.issues.some((issue) => issue.id === response.issueId)) fail("Unknown sage issue.");
    if ((response.action === "needs-decision" || response.questionId !== null) && !proposal.questions.some((question) => question.id === response.questionId)) fail("Unresolved critique must link to a human decision.");
    if (response.action === "rejected" && response.questionId !== null) fail("Rejected critique cannot carry a pending question link.");
  }
  const selection = proposalSelection(proposal);
  // Reuse the brief contract, including duplicates, names and base-skill exclusion.
  attempt(() => validateWorkerAddons(selection));
  if (proposal.questions.length) {
    if (proposal.brief !== null) fail("Unresolved decisions cannot produce an executable brief.");
  } else if (!proposal.brief) fail("A decision-ready proposal requires a complete execution brief.");
  else attempt(() => {
    const rawAcceptance = proposal.brief!.acceptance;
    const brief = requireProof(validateBrief({ ...proposal.brief, ...selection }));
    if (JSON.stringify(rawAcceptance) !== JSON.stringify(proposal.acceptance)) fail("Displayed and executable acceptance criteria must match.");
    else if (JSON.stringify(brief.acceptance) !== JSON.stringify(proposal.acceptance)) {
      proposal.brief = { ...proposal.brief!, acceptance: brief.acceptance };
      proposal.acceptance = brief.acceptance;
    }
  });
  if (errors.length) throw new Error(errors.join("\n"));
  return proposal;
}

function sourceBytes(project: string, path: string): Buffer {
  safePath(path);
  if (path.split("/").some((part) => /^\.env(?:\.|$)|^(?:auth|credentials)\.json$|\.(?:pem|key|p12)$/i.test(part))) throw new Error(`Sensitive source cannot enter a proposal packet: ${path}`);
  const absolute = join(project, path);
  const real = realpathSync(absolute);
  if (real !== resolve(absolute) || !real.startsWith(project + sep) || !lstatSync(absolute).isFile()) throw new Error(`Source must be a regular project file, not a symlink: ${path}`);
  return readFileSync(absolute);
}

// Returns only files actually grounding the proposal or required by its executable packet.
export function proposalSources(project: string, proposal: Proposal, request: Request): string[] {
  const sources = new Map<string, Buffer>();
  for (const path of proposal.brief?.inputs ?? []) sources.set(path, sourceBytes(project, path));
  const state = relative(request.project, join(jobStateRoot(request.project), request.id));
  const errors: string[] = [];
  for (const fact of proposal.facts) {
    // The recon packet labels the request "request.intent" and models copy it as the source; it is the same text as @intent.
    if (fact.kind === "user" && fact.source === "request.intent") fact.source = "@intent";
    if (fact.kind === "inference") {
      if (fact.source !== null || fact.quote !== null) errors.push("Inferences must be marked as inferences, not fabricated source evidence.");
      continue;
    }
    if (!fact.source || !fact.quote) { errors.push("Observed and user facts require an exact source and quote."); continue; }
    let content: string;
    if (fact.kind === "user") {
      if (fact.source === "@intent") content = request.intent;
      else if (/^@answer:[1-9][0-9]*$/.test(fact.source)) content = request.answers[Number(fact.source.slice(8)) - 1] ?? "";
      else { errors.push(`User facts must cite @intent or @answer:N, not ${fact.source}.`); continue; }
    } else {
      try {
        safePath(fact.source);
        if (fact.source === ".git/caissa" || fact.source.startsWith(".git/caissa/") || fact.source === state || fact.source.startsWith(`${state}/`)) throw new Error("Generated discussion is not project evidence.");
        const bytes = sources.get(fact.source) ?? sourceBytes(project, fact.source);
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        if (/^\uFEFF?%PDF-/u.test(content) || /[\x00-\x08\x0e-\x1f]/u.test(content) || !content.includes(fact.quote)) throw new Error("Unconfirmable text quote.");
        sources.set(fact.source, bytes);
      } catch {
        fact.kind = "inference";
        fact.source = fact.quote = null;
      }
      continue;
    }
    // User prose may be reflowed; observed file quotes above remain exact.
    if (!content.replace(/\s+/gu, " ").includes(fact.quote.replace(/\s+/gu, " "))) errors.push(`Unsupported quote in ${fact.source}: ${fact.quote}`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  for (const path of sources.keys()) if (path.startsWith(`${state}/`)) throw new Error("A proposal cannot use its own generated discussion as project evidence.");
  for (const path of proposal.brief?.outputs ?? []) {
    if (path === state || path.startsWith(`${state}/`)) throw new Error("Worker output cannot overwrite its own coordination records.");
  }
  return [...sources.keys()].sort();
}

export function assertProposalPacket(project: string, packet: string, digest: string): Proposal {
  if (manifest(packet).digest !== digest) throw new Error("Proposal packet changed; present the new proposal before requesting go.");
  const request: Request = JSON.parse(readFileSync(join(packet, "request.json"), "utf8"));
  if (request.project !== project) throw new Error("Proposal belongs to a different project location.");
  const sage = validateSage(JSON.parse(readFileSync(join(packet, "sage.json"), "utf8")));
  const proposal = validateProposal(JSON.parse(readFileSync(join(packet, "proposal.json"), "utf8")), sage);
  for (const file of manifest(join(packet, "sources")).files) {
    if (file.path === "context/foundation/caissa-state.md") continue;
    if (createHash("sha256").update(sourceBytes(project, file.path)).digest("hex") !== file.sha256) throw new Error(`Proposal source changed: ${file.path}. Reconsider before go.`);
  }
  return proposal;
}

export function proposalSelection(proposal: Proposal) {
  return { tools: proposal.tools.map(item => item.name), skills: proposal.skills.map(item => item.name), mcp: proposal.mcp.map(item => item.name) };
}

export function proposalMarkdown(proposal: Proposal, sage: Sage): string {
  const lines = ["# Propozycja — bez zgody na wykonanie", "", proposal.summary, "", "## Ustalenia i ich pochodzenie", ""];
  for (const fact of proposal.facts) lines.push(`- [${fact.kind}] ${fact.statement}${fact.source ? ` — ${fact.source}: ${JSON.stringify(fact.quote)}` : ""}`);
  lines.push("", "## Co zachować / zależności", "", ...proposal.preserve.map((item) => `- ${item}`), "", "## Warianty", "");
  for (const option of proposal.options) lines.push(`### ${option.id}: ${option.description}`, ...option.benefits.map((item) => `- Korzyść: ${item}`), ...option.costs.map((item) => `- Koszt/ryzyko: ${item}`), "");
  lines.push(`Rekomendacja: **${proposal.recommendation.optionId}**. ${proposal.recommendation.why}`, "", "## Krytyka mędrca i odpowiedzi", "");
  for (const issue of sage.issues) {
    const response = proposal.sageResponses.find((row) => row.issueId === issue.id)!;
    lines.push(`- ${issue.id}: ${issue.concern} Skutek: ${issue.consequence}`, `  Sugestia: ${issue.suggestion}`, `  ${response.action}: ${response.why}${response.questionId ? ` → ${response.questionId}` : ""}`);
  }
  lines.push("", "## Decyzje użytkownika", "");
  if (!proposal.questions.length) lines.push("Brak nierozstrzygniętych decyzji. Nadal potrzebne jest rzeczywiste „go” na poniższy rezultat.");
  for (const question of proposal.questions) lines.push(`### ${question.id}: ${question.question}`, question.why, ...question.options.map((option) => `- ${option}${option === question.recommended ? " (rekomendowane)" : ""}`), "");
  lines.push("", "## Kryteria rezultatu", "", ...proposal.acceptance.map((row) => `- ${row.id}: ${row.requirement}${proofText(row)}`), "", "## Dobór narzędzi", "");
  for (const kind of ["tools", "skills", "mcp"] as const) {
    for (const item of proposal[kind]) lines.push(`- ${kind}: ${item.name} — ${item.why}`);
  }
  if (!proposal.tools.length && !proposal.skills.length && !proposal.mcp.length) lines.push("Worker dostaje samą bazę, bez dodatków.");
  lines.push("", "## Plan wykonania i sprawdzenia — jeszcze niewykonany", "");
  if (proposal.brief) {
    lines.push(`Cel: ${proposal.brief.goal}`, `Kontekst: ${proposal.brief.context}`, "", "Ograniczenia:", ...proposal.brief.constraints.map((item) => `- ${item}`), "", "Wejścia:", ...proposal.brief.inputs.map((path) => `- ${path}`), "", "Zakres główny (outputs):", ...proposal.brief.outputs.map((path) => `- ${path}`), "", "Planowane polecenia:", ...proposal.brief.checks.map((check) => `- ${check.name}: ${JSON.stringify(check.argv)}`), "", "Każde kryterium i niezbędność zmian poza zakresem głównym oceni niezależny arbiter na rzeczywistym kandydacie. Brak poleceń nie oznacza braku oceny treści.");
  } else lines.push("Brak pakietu wykonawczego: najpierw odpowiedzi na powyższe pytania. Nie uruchomiono workera.");
  lines.push("", "Źródła procesu: recon.md, sage.json i feasibility.md obok tej propozycji; ślady klientów w ../evidence/. Propozycja nie jest dowodem wykonania, zgodą na publikację ani odbiorem.", "");
  return lines.join("\n");
}
