import "./test-home.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { copyInputs, manifest } from "./outcome.ts";
import { discussionStatus, readyProposal } from "./discussion.ts";
import { proposalMarkdown, proposalSources, validateCounselModels, validateProposal } from "./proposal.ts";
import { transition } from "./runtime.ts";
import type { CounselModels, Proposal, Request, Sage } from "./proposal.ts";

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
const models: CounselModels = { king: { client: "omp", model: "openai-codex/gpt-6-luna" }, sage: { client: "claude", model: "haiku" }, queen: { client: "omp", model: "openai-codex/gpt-6-luna" } };
const sage: Sage = { issues: [{ id: "privacy", concern: "Publication is not authorized", consequence: "A draft might be published", suggestion: "Keep this outcome local" }] };
const original: Proposal = {
  summary: "Prepare a private outline", facts: [{ kind: "observed", statement: "Publication requires a separate decision", source: "source.md", quote: "Private draft only" }],
  preserve: ["No publication"], options: [{ id: "draft", description: "Local outline", benefits: ["Review before publication"], costs: ["Not distributed"] }, { id: "wait", description: "Do nothing", benefits: ["No changes"], costs: ["No outline"] }],
  recommendation: { optionId: "draft", why: "Fits the request without publishing" }, questions: [], acceptance: [{ id: "scope", requirement: "Private outline, not a published course", files: ["outline.md"] }],
  sageResponses: [{ issueId: "privacy", action: "adopted", why: "Output is only a local file", questionId: null }], tools: [], skills: [], mcp: [],
  brief: { goal: "Prepare a private outline", context: "Publication requires separate approval", constraints: ["No publication"], inputs: ["source.md"], outputs: ["outline.md"], acceptance: [{ id: "scope", requirement: "Private outline, not a published course", files: ["outline.md"] }], checks: [] },
};

function fixture() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "caissa-proposal-")));
  temporary.push(project);
  for (const args of [["init", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]]) {
    const result = Bun.spawnSync(["git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  writeFileSync(join(project, "source.md"), "Private draft only\nAudience: educators\n");
  const directory = join(project, ".git/caissa", "outline");
  const packet = join(directory, "deliberation/1/packet");
  mkdirSync(join(packet, "sources"), { recursive: true });
  const request: Request = { id: "outline", project, intent: "Prepare an outline", answers: ["Keep it private"], models, trial: true, snapshot: {} };
  const requestBytes = JSON.stringify(request);
  const proposal = structuredClone(original);
  writeFileSync(join(packet, "request.json"), requestBytes);
  writeFileSync(join(packet, "sage.json"), JSON.stringify(sage));
  writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal));
  writeFileSync(join(packet, "proposal.md"), proposalMarkdown(proposal, sage));
  copyInputs(project, join(packet, "sources"), proposalSources(project, proposal, request));
  const digest = manifest(packet).digest;
  const state = { version: 1, id: "outline", project, revision: 1, phase: "awaiting-go", requestDigest: createHash("sha256").update(requestBytes).digest("hex"), packetDigest: digest, token: "identity", host: "test", socket: "test", closed: true };
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify(state));
  return { project, directory, packet, request, proposal, digest, state };
}

test("a pending human choice cannot be turned into an executable packet", () => {
  const proposal = structuredClone(original);
  proposal.questions = [{ id: "audience", question: "Which audience?", why: "Changes the material", options: ["Educators", "Learners"], recommended: "Educators" }];
  expect(() => validateProposal(proposal, sage)).toThrow("Unresolved decisions");
  proposal.brief = null;
  proposal.sageResponses[0].questionId = "audience"; // Accepting a concern may mean asking the human, not resolving it.
  expect(validateProposal(proposal, sage).questions[0].id).toBe("audience");
  proposal.questions = [];
  proposal.sageResponses[0].questionId = null;
  expect(() => validateProposal(proposal, sage)).toThrow("complete execution brief");
});

test("synthesis cannot silently drop critique or point its unresolved issue at a nonexistent decision", () => {
  expect(() => validateProposal({ ...original, sageResponses: [] }, sage)).toThrow("Every sage issue");
  expect(() => validateProposal({ ...original, sageResponses: [original.sageResponses[0], original.sageResponses[0]] }, sage)).toThrow("Every sage issue");
  expect(() => validateProposal({ ...original, sageResponses: [{ ...original.sageResponses[0], action: "needs-decision", questionId: "missing" }] }, sage)).toThrow("human decision");
  const proposal = structuredClone(original);
  proposal.brief!.acceptance[0].requirement = "Publish the course";
  expect(() => validateProposal(proposal, sage)).toThrow("acceptance criteria must match");
});

test("a proposal criterion may name the brief checks that prove it, and only existing ones", () => {
  const proposal = structuredClone(original);
  proposal.brief!.checks = [{ name: "outline", argv: ["test", "-s", "outline.md"] }];
  proposal.acceptance[0].checks = proposal.brief!.acceptance[0].checks = ["outline"];
  expect(validateProposal(proposal, sage).brief!.acceptance[0].checks).toEqual(["outline"]);
  proposal.acceptance[0].checks = proposal.brief!.acceptance[0].checks = ["smoke"];
  expect(() => validateProposal(proposal, sage)).toThrow("Kryterium scope wskazuje checki, których nie ma w briefie: smoke.");
  delete proposal.acceptance[0].checks; delete proposal.brief!.acceptance[0].checks; delete proposal.acceptance[0].files; delete proposal.brief!.acceptance[0].files;
  expect(() => validateProposal(proposal, sage)).toThrow("Kryteria bez dowodu: scope.");
});

test("user decisions cannot be invented", () => {
  const { project, request, proposal } = fixture();
  proposal.facts = [{ kind: "user", statement: "Keep it private", source: "@answer:1", quote: "Keep it private" }];
  expect(proposalSources(project, proposal, request)).toEqual(["source.md"]);
  proposal.facts[0].quote = "Publish it";
  expect(() => proposalSources(project, proposal, request)).toThrow("Unsupported quote");
  proposal.facts[0] = { kind: "inference", statement: "It can be public", source: "source.md", quote: "Private draft only" };
  expect(() => proposalSources(project, proposal, request)).toThrow("Inferences");
});

// client-app-test 2026-10-25: round 1 failed twice, one error at a time; the recon label request.intent was copied as a source.
test("validation reports every problem at once, and request.intent is read as @intent", () => {
  const { project, request, proposal } = fixture();
  proposal.facts = [{ kind: "user", statement: "Outline", source: "request.intent", quote: "Prepare an outline" }];
  expect(proposalSources(project, proposal, request)).toEqual(["source.md"]);
  expect(proposal.facts[0]!.source).toBe("@intent");
  proposal.facts = [{ kind: "user", statement: "x", source: "@answer:1", quote: "Publish it" }, { kind: "user", statement: "y", source: "request.answers", quote: "Keep it private" }];
  expect(() => proposalSources(project, proposal, request)).toThrow(/Unsupported quote in @answer:1: Publish it\nUser facts must cite @intent or @answer:N, not request.answers\./);
  const broken = structuredClone(original);
  broken.recommendation.optionId = "missing"; broken.sageResponses = [];
  expect(() => validateProposal(broken, sage)).toThrow(/Recommendation must identify an offered option\.\nEvery sage issue requires exactly one response\./);
});

test("a change outside the quoted line invalidates the handoff and requests refresh", async () => {
  const { project, directory, digest } = fixture();
  expect(readyProposal(directory, project, digest).brief.outputs).toEqual(["outline.md"]);
  writeFileSync(join(project, "source.md"), "Private draft only\nAudience: children\n");
  expect(() => readyProposal(directory, project, digest)).toThrow("Proposal source changed");
  const log = spyOn(console, "log").mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    await discussionStatus(directory, project, "status");
    const status = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(status.integrity).toBe("invalid");
    expect(status.next).toContain(`clarify ${JSON.stringify(project)} --id outline --refresh`);
  } finally { log.mockRestore(); process.exitCode = exitCode ?? 0; }
});

test("the shown proposal and current version must match the approval", () => {
  const { project, directory, packet, digest, state, proposal } = fixture();
  writeFileSync(join(packet, "proposal.md"), "A different proposal shown to the human");
  expect(() => readyProposal(directory, project, digest)).toThrow("Proposal packet changed");
  proposal.brief!.outputs = ["educator-outline.md"];
  writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal));
  writeFileSync(join(packet, "proposal.md"), proposalMarkdown(proposal, sage));
  state.packetDigest = manifest(packet).digest;
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify(state));
  expect(() => readyProposal(directory, project, digest)).toThrow("current decision-ready");
  expect(readyProposal(directory, project, state.packetDigest).brief.outputs).toEqual(["educator-outline.md"]);
  state.phase = "needs-decision";
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify(state));
  expect(() => readyProposal(directory, project, state.packetDigest)).toThrow("resolve decisions");
});

test("changing the selected addons invalidates approval", () => {
  const { project, directory, packet, digest, proposal } = fixture();
  proposal.tools = [{ name: "browser", why: "Inspect preview" }];
  writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal));
  expect(() => readyProposal(directory, project, digest)).toThrow("Proposal packet changed");
});

test("preparation cannot reserve its own coordination records as worker output", () => {
  const { project, request, proposal, directory } = fixture();
  proposal.brief!.outputs = [relative(project, join(directory, "deliberation.json"))];
  expect(() => proposalSources(project, proposal, request)).toThrow("coordination records");
});

test("preparation trials reject Astra and warn when sage shares the native king's family", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const nativeKing = validateCounselModels({ ...models, king: { client: "claude", model: "opus" } }, false);
    expect(nativeKing.sage.client).toBe("claude");
    expect(warn.mock.calls.some((call) => String(call[0]).includes("native conversation king"))).toBe(true);
    warn.mockClear();
    const sameFamily = validateCounselModels({ ...models, king: { client: "omp", model: "openai-codex/gpt-6-luna" }, sage: { client: "omp", model: "openai-codex/gpt-6-luna" } }, true);
    expect(sameFamily.sage.model).toBe(sameFamily.king.model);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
  expect(() => validateCounselModels({ ...models, king: { client: "omp", model: "openai-codex/gpt-6-astra" } }, true)).toThrow("Astra");
});

test("a concurrent clarification cannot overwrite an approval transition", async () => {
  const { directory } = fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const approved = transition(directory, async () => {
    await held;
    writeFileSync(join(directory, "decision.txt"), "Approved current proposal");
  });
  await expect(transition(directory, async () => { writeFileSync(join(directory, "decision.txt"), "Unapproved replacement"); })).rejects.toThrow("EEXIST");
  release(); await approved;
  expect(readFileSync(join(directory, "decision.txt"), "utf8")).toBe("Approved current proposal");
});

test("selection preserves exact names and reasons while rejecting duplicates", () => {
  for (const kind of ["tools", "skills", "mcp"] as const) {
    const proposal = structuredClone(original);
    const name = kind === "tools" ? "browser" : kind === "skills" ? "drafting" : "chosen";
    proposal[kind] = [{ name, why: "Needed" }];
    expect(validateProposal(proposal, sage)[kind]).toEqual([{ name, why: "Needed" }]);
    expect(proposalMarkdown(proposal, sage)).toContain(`${kind}: ${name} — Needed`);
    proposal[kind].push({ name, why: "Again" });
    expect(() => validateProposal(proposal, sage)).toThrow("unique");
  }
});


test("user quotations tolerate prose reflow but never changed wording or invented file evidence", () => {
  const { project, request, proposal, directory } = fixture();
  request.intent = "Keep the draft private.\n\nDo not publish it.";
  proposal.facts = [{ kind: "user", statement: "No publication", source: "@intent", quote: "Keep the draft private. Do not publish it." }];
  expect(proposalSources(project, proposal, request)).toEqual(["source.md"]);
  proposal.facts[0].quote = "Keep the draft private. Publish it.";
  expect(() => proposalSources(project, proposal, request)).toThrow("Unsupported quote");
  proposal.facts = [{ kind: "observed", statement: "Private draft", source: "source.md", quote: "Private\ndraft only" }];
  proposalSources(project, proposal, request);
  expect(proposal.facts[0]).toMatchObject({ kind: "inference", source: null, quote: null });
  proposal.facts = [];
  proposal.brief!.inputs = [relative(project, join(directory, "deliberation/1/packet/proposal.md"))];
  expect(() => proposalSources(project, proposal, request)).toThrow();
});

test("inferences need no fabricated citation, while observations and user declarations still need sources", () => {
  const { project, request } = fixture();
  const raw = { ...structuredClone(original), facts: [{ kind: "inference", statement: "A private outline is sufficient for review" }] };
  expect(proposalSources(project, validateProposal(raw, sage), request)).toEqual(["source.md"]);
  for (const kind of ["user", "observed"]) {
    expect(() => validateProposal({ ...raw, facts: [{ kind, statement: "Publication was approved" }] }, sage)).toThrow();
  }
  expect(() => validateProposal({ ...raw, facts: [{ kind: "inference", statement: "Approval inferred", source: "@intent", quote: "go" }] }, sage)).toThrow();
});

test("an omitted optional critique link cannot hide a needs-decision disposition", () => {
  const { project, request } = fixture();
  const raw = { ...structuredClone(original), sageResponses: [{ issueId: "privacy", action: "adopted", why: "No publication is planned" }] };
  expect(proposalSources(project, validateProposal(raw, sage), request)).toEqual(["source.md"]);
  raw.sageResponses[0].action = "needs-decision";
  expect(() => validateProposal(raw, sage)).toThrow("Unresolved critique");
});

for (const source of ["/outside/source.md", "../source.md", "document.pdf", "binary.dat", ".git/caissa/outline/report.md", "missing-quote.md"]) {
  test(`unconfirmable observation becomes an inference: ${source}`, () => {
    const { project, request, proposal } = fixture();
    if (!source.startsWith("/") && !source.startsWith("../")) {
      mkdirSync(join(project, source, ".."), { recursive: true });
      writeFileSync(join(project, source), source.endsWith(".pdf") ? "%PDF-1.7 Private draft only" : source.endsWith(".dat") ? "Private draft only\0" : source.startsWith(".git/") ? "Private draft only" : "Different text");
    }
    proposal.facts[0].source = source;
    proposalSources(project, proposal, request);
    expect(proposal.facts[0]).toEqual({ kind: "inference", statement: original.facts[0].statement, source: null, quote: null });
    expect(proposalMarkdown(proposal, sage)).toContain(`[inference] ${original.facts[0].statement}`);
    expect(proposalMarkdown(proposal, sage)).not.toContain(`${source}:`);
  });
}

test("confirmable text observations stay observed", () => {
  const { project, request, proposal } = fixture();
  proposalSources(project, proposal, request);
  expect(proposal.facts).toEqual(original.facts);
  proposal.facts[0].quote = "\uFEFFPrivate draft only";
  writeFileSync(join(project, "source.md"), proposal.facts[0].quote);
  proposalSources(project, proposal, request);
  expect(proposal.facts[0]).toMatchObject({ kind: "observed", source: "source.md", quote: "\uFEFFPrivate draft only" });
});

test("king memory changes do not invalidate approval", () => {
  const { project, packet, directory, request, proposal, state } = fixture();
  const path = "context/foundation/caissa-state.md";
  mkdirSync(join(project, "context/foundation"), { recursive: true });
  writeFileSync(join(project, path), "Private draft only");
  proposal.facts[0].source = path;
  copyInputs(project, join(packet, "sources"), proposalSources(project, proposal, request));
  writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal));
  state.packetDigest = manifest(packet).digest;
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify(state));
  writeFileSync(join(project, path), "King recorded the proposal");
  expect(readyProposal(directory, project, state.packetDigest).brief.outputs).toEqual(["outline.md"]);
});
