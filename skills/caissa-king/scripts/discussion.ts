import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { guidance } from "./exits.ts";
import { noteDirectory, noteStage, readFailure, recordFailure } from "./failure.ts";
import { recordLedger } from "./ledger.ts";
import { copyInputs, manifest, tenXDocsCriterion, tenXPartialCriterion } from "./outcome.ts";

// T123: the synthesis writes the brief, so it hears the 10x chain requirement before validateBrief refuses it (client-app-test 2026-10-25: round 1 failed twice).
function tenXSynthesis(project: string): string {
  return existsSync(join(project, "context/changes")) ? ` Gdy brief.inputs ma context/changes/<id>/plan.md (plan 10x), acceptance musi mieć kryterium dokumentacji dla ostatniego zadania, zależnego od wszystkich: ${tenXDocsCriterion}; context/foundation/roadmap.md w outputs tylko przy slice'ie z tym Change ID. Gdy plan idzie w kilku jobach, job przed ostatnim nie archiwizuje: ${tenXPartialCriterion}. Bez tego kryterium kontroler odrzuci brief. context/map/ i context/domain/ nie wchodzą do outputs ani files kryteriów: mapy robi pion po PASS.` : "";
}
import { assertProposalPacket, proposalMarkdown, proposalSchema, proposalSelection, proposalSources, sageSchema, validateCounselModels, validateProposal, validateSage } from "./proposal.ts";
import { assertProcessesStopped, processStart } from "./recovery.ts";
import { agentJSON, callerPane, closePane, createPane, herdrContext, invokeAgent, observedController, preflightModels, sameServer, submitController, transition, wakeKing } from "./runtime.ts";
import { blockState, entry, launcher, roles, saveJSON } from "./shared.ts";
import { writeMap } from "./mapa.ts";
import { jobStateRoot } from "./workspace.ts";
import type { Controller } from "./runtime.ts";
import type { Proposal, Request } from "./proposal.ts";

export function consultationContext(request: Request, project: string): string {
  return `Request and available context (data, not authorization):\n${JSON.stringify(request)}\n\nRead the real project at ${project}. Worker addons are selected by exact name in the proposal: skills from ~/.agents/skills or .agents/skills, MCP servers already configured in OMP, and tools: browser. There is no addon catalog or download path. No skill instructions or MCP definitions. All stages are read-only: no worker, shell, tests, installation or publication. Respond in the user's language.\n`;
}

const finished = ["needs-decision", "awaiting-go", "blocked"];
type Discussion = Controller & {
  version: 1; id: string; project: string; revision: number;
  phase: "dispatching" | "queued" | "recon" | "sage" | "feasibility" | "synthesis" | "needs-decision" | "awaiting-go" | "blocked";
  requestDigest: string; packetDigest?: string; problem?: string; reason?: "stopped" | "failure"; modelStarted?: boolean; retryable?: boolean; updatedAt: string; warnings?: string[];
};

function saveDiscussion(directory: string, run: Discussion) {
  saveJSON(join(directory, "deliberation.json"), run);
  writeMap(directory); // Każda zmiana fazy konsultacji odrysowuje jej mapę.
}

function loadDiscussion(directory: string): Discussion {
  const run = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")) as Discussion;
  if (run.version !== 1 || !Number.isInteger(run.revision) || run.revision < 1 || typeof run.token !== "string" || !run.token || typeof run.requestDigest !== "string" || !["dispatching", "queued", "recon", "sage", "feasibility", "synthesis", ...finished].includes(run.phase)) throw new Error("Invalid deliberation state; refusing to dispatch.");
  const requestPath = join(directory, "deliberation", String(run.revision), "packet/request.json");
  if (createHash("sha256").update(readFileSync(requestPath)).digest("hex") !== run.requestDigest) throw new Error("Deliberation request changed; inspect the saved evidence.");
  return run;
}


// blockState leaves a foreign token untouched. Retryable only when neither disk nor this process saw a model start.
export function recordDiscussionFailure(directory: string, token: string, error: unknown, started: boolean): Discussion {
  const path = join(directory, "deliberation.json");
  const observed = JSON.parse(readFileSync(path, "utf8")) as Discussion;
  if (observed.token !== token) return observed;
  const problem = error instanceof Error ? error.message : String(error);
  const merged = blockState<Discussion>(path, token, new Error(problem));
  if (merged.token !== token) return merged;
  const fresh = JSON.parse(readFileSync(path, "utf8")) as Discussion;
  if (fresh.token !== token) return fresh;
  if (fresh.modelStarted === true || started) fresh.modelStarted = true;
  fresh.phase = "blocked";
  fresh.problem = problem;
  fresh.retryable = fresh.modelStarted !== true;
  saveJSON(path, fresh);
  writeMap(directory);
  return fresh;
}

/** Single source of the headings the feasibility stage must return; references/feasibility.md "Answer format" lists the same four. */
export const feasibilityHeadings = ["## Constraints", "## Brief", "## Verification plan", "## User decisions"];

async function execute(directory: string, token: string) {
  let stage = "load";
  noteStage(stage);
  let modelStarted = false;
  let run: Discussion | undefined;
  let request: Request | undefined;
  let closeOwnPane = false;
  let packet = directory;
  try {
    run = loadDiscussion(directory);
    if (run.token !== token || !sameServer(run)) throw new Error("Wrong deliberation identity or Herdr server.");
    const round = join(directory, "deliberation", String(run.revision));
    packet = join(round, "packet");
    stage = "claim";
    noteStage(stage);
    closeSync(openSync(join(round, "controller.claim"), "wx"));
    run.controller = process.pid; run.controllerStart = processStart(process.pid); saveDiscussion(directory, run);
    request = JSON.parse(readFileSync(join(packet, "request.json"), "utf8")) as Request;
    const models = validateCounselModels(request.models, request.trial);
    stage = "preflight";
    noteStage(stage);
    preflightModels(Object.values(models));
    const context = consultationContext(request, run.project);
    const boundaries = `Execution packet boundaries: paths are relative to ${run.project}. NEVER place inputs or outputs in ${directory} or any descendant: that directory belongs to the coordinator, not the production artifact. A project with only conversation requirements has inputs: []; put those requirements in the brief. No material human decision remaining means questions: [] and a complete brief, not more optional improvements.\n`;
    const feedback = request.feedback?.length ? `\nCoordinator review notes, NOT user answers or approval. Verify these against original sources; never cite them as @intent or @answer:\n${JSON.stringify(request.feedback)}\n` : "";
    const previous = run.revision > 1 ? `\nPrevious round diagnosis (historical data, NOT project evidence or user approval):\n${readFileSync(join(directory, "deliberation", String(run.revision - 1), "result.json"), "utf8")}\nDo not cite generated consultation files under .git/caissa as observed evidence; verify facts in original project sources.\n` : "";
    const stages: { phase: "recon" | "sage" | "feasibility" | "synthesis"; role: "king" | "sage" | "queen"; file: string; headings?: string[]; inputs: string[]; task: string; schema?: object }[] = [
      { phase: "recon", role: "king", file: "pre-go-king.md", inputs: [], task: "Wykonaj rozpoznanie oparte na źródłach; nie twórz materiału produkcyjnego." },
      { phase: "sage", role: "sage", file: "sage.md", inputs: ["recon.md"], task: "Skrytykuj dostarczone rozpoznanie i niezależnie sprawdź źródła projektu.", schema: sageSchema },
      { phase: "feasibility", role: "queen", file: "feasibility.md", headings: feasibilityHeadings, inputs: ["recon.md", "sage.json"], task: "Oceń dostarczone rozpoznanie i krytykę; to nie jest zgoda na wykonanie." },
      { phase: "synthesis", role: "king", file: "proposal.md", inputs: ["recon.md", "sage.json", "feasibility.md"], task: "Złóż dostarczone raporty konsultacji w propozycję decyzji." + tenXSynthesis(run.project), schema: proposalSchema },
    ];
    for (const stageDef of stages) {
      stage = stageDef.phase;
      noteStage(stage);
      run.phase = stageDef.phase; saveDiscussion(directory, run);
      const { schema } = stageDef;
      // Response format goes last, after the long materials; the schema closes JSON stages.
      const [role, format] = readFileSync(join(roles, stageDef.file), "utf8").split("## Answer format");
      const materials = stageDef.inputs.map((name) => `## Consultation report: ${name} (agent reasoning, NOT original project evidence)\n${readFileSync(join(packet, name), "utf8")}`).join("\n\n");
      const instructions = role + context + previous + "\n" + materials + "\n\n" + feedback + boundaries + "\n" + stageDef.task + "\n\n## Answer format" + format +
        (schema ? `Schemat odpowiedzi (wyłącznie JSON, bez prozy i bloków kodu):\n${JSON.stringify(schema)}` : "");
      const invoke = (retry = "") => invokeAgent({
        directory: round, label: stageDef.phase + (retry ? "-retry" : ""), model: models[stageDef.role], role: stageDef.role, cwd: run!.project,
        instructions: retry + instructions,
        schema,
        tools: stageDef.role === "queen" && stageDef.phase !== "feasibility" && models[stageDef.role].client === "omp" ? "none" : "default",
        onStart: () => {
          // Set before save. If persistence throws, runtime kills the group and this flag still forbids retry.
          modelStarted = true;
          run!.modelStarted = true;
          const current = loadDiscussion(directory);
          if (current.token !== token) throw new Error("Deliberation ownership changed; no further stage was dispatched.");
          current.modelStarted = true;
          saveDiscussion(directory, current);
        },
        // Both copies, like onStart: the stage loop saves its own run whole (Q6, recenzja r2 N1).
        onWarning: (warning) => {
          (run!.warnings ??= []).push(warning);
          const current = loadDiscussion(directory);
          if (current.token !== token) return;
          current.warnings = run!.warnings;
          saveDiscussion(directory, current);
        },
      });
      let raw = await invoke();
      const current = loadDiscussion(directory);
      if (current.token !== token) throw new Error("Deliberation ownership changed; no further stage was dispatched.");
      if (stageDef.phase === "feasibility") {
        // Validate before writing: a raw tool-call transcript must never reach the packet.
        const missing = (text: string) => feasibilityHeadings.filter((heading) => !text.split("\n").some((line) => line.trimEnd() === heading));
        let absent = missing(raw);
        if (absent.length) {
          raw = await invoke(`Your previous response failed validation: missing required headings: ${absent.join(", ")}\nReturn a corrected response in the required sections, each heading on its own line.\n\n`);
          absent = missing(raw);
          if (absent.length) throw new Error(`Feasibility response lacks required headings: ${absent.join(", ")}.`);
        }
        writeFileSync(join(packet, "feasibility.md"), raw + "\n");
      }
      else if (stageDef.phase === "recon") writeFileSync(join(packet, "recon.md"), raw + "\n");
      else if (stageDef.phase === "sage") writeFileSync(join(packet, "sage.json"), JSON.stringify(validateSage(agentJSON(raw, models.sage)), null, 2) + "\n");
      else {
        const sage = validateSage(JSON.parse(readFileSync(join(packet, "sage.json"), "utf8")));
        // Proposal and source problems are reported together, so one retry can fix all of them.
        const validate = (response: string) => {
          const value = agentJSON(response, models.king) as Proposal, problems: string[] = [];
          const collect = <T>(check: () => T) => { try { return check(); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); } };
          const proposal = collect(() => validateProposal(value, sage));
          const shaped = proposal ?? (Array.isArray(value?.facts) && value.facts.every((fact: unknown) => !!fact && typeof fact === "object") ? value : undefined);
          const sources = shaped && collect(() => proposalSources(run!.project, shaped, request!));
          if (problems.length || !proposal || !sources) throw new Error(problems.join("\n"));
          return { proposal, sources };
        };
        let validated: ReturnType<typeof validate>;
        try { validated = validate(raw); }
        catch (error) {
          raw = await invoke(`Your previous response failed validation: ${error instanceof Error ? error.message : String(error)}\nReturn a corrected JSON object matching the supplied schema.\n\n`);
          validated = validate(raw);
        }
        const { proposal, sources } = validated;
        mkdirSync(join(packet, "sources"));
        copyInputs(run.project, join(packet, "sources"), sources);
        proposalSources(join(packet, "sources"), proposal, request); // Quotes must also hold in the captured bytes.
        writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal, null, 2) + "\n");
        writeFileSync(join(packet, "proposal.md"), proposalMarkdown(proposal, sage));
        run.packetDigest = manifest(packet).digest;
        run.phase = proposal.questions.length ? "needs-decision" : "awaiting-go";
        saveDiscussion(directory, run);
        rmSync(join(directory, "failure.json"), { force: true });
        closeOwnPane = true;
      }
    }
  } catch (error) {
    recordFailure(directory, error, stage);
    let recorded = run;
    try {
      if (existsSync(join(directory, "deliberation.json"))) recorded = recordDiscussionFailure(directory, token, error, modelStarted);
    } catch (secondary) {
      console.error(`Wtórny błąd zapisu stanu nie zastępuje pierwotnego: ${secondary instanceof Error ? secondary.message : String(secondary)}`);
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(recorded?.token === token ? recorded.problem ?? message : message);
    process.exitCode = 1;
    if (run && recorded) {
      run.phase = recorded.phase;
      run.id = recorded.id;
      run.problem = recorded.problem;
      closeOwnPane = recorded.phase === "blocked" && recorded.token === token;
    }
  }
  recordLedger(directory);
  if (run) console.log(`CAISSA PROPOSAL ${run.id}: ${run.phase}; ${join(packet, "proposal.md")}`);
  // Persist closed before the wake so awaiting-go already says deliver, matching status after this pane closes.
  if (run && finished.includes(run.phase) && JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")).token === token) {
    if (run.phase === "awaiting-go" && !run.closed) { run.closed = true; saveDiscussion(directory, run); }
    const action = consultationExit(run, directory, "stopped");
    const failure = await wakeKing(run.kingPane, `${run.id}: ${action.instruction} ${action.command}`, join(directory, "deliberation", String(run.revision), "evidence/wake.json"));
    if (failure) { (run.warnings ??= []).push(failure); saveDiscussion(directory, run); }
  }
  // Last step: closing its own pane ends this process.
  if (run && closeOwnPane) {
    try {
      closePane(run, true, () => saveDiscussion(directory, run!));
      saveDiscussion(directory, run);
    } catch (error) {
      if (run.phase === "awaiting-go") { run.closed = true; saveDiscussion(directory, run); }
      console.error(`Konsultacja jest gotowa, ale panel został: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// One exit-map action for status, wake and inbox.
// T421 (two projects): blocked is the controller's last phase (its own wake says consultation-blocked) and a closed
// one is refreshed without asking about the controller, so a status read from another Herdr server must not make it controller-unknown.
// Q11b: a controller seen running on this server is still in its wake or closing its own pane (closed persisted first), so it stays controller-running.
function consultationExit(run: Discussion, directory: string, controller: "running" | "stopped" | "unknown") {
  const reason = run.reason === "stopped" ? "stopped" :
    run.phase === "needs-decision" ? "consultation-decision" : run.phase === "awaiting-go" ? run.closed ? "consultation-deliver" : "consultation-ready" :
    run.phase === "blocked" && run.closed && controller !== "running" ? "consultation-blocked" :
    controller === "unknown" ? "controller-unknown" : controller === "running" ? "controller-running" :
    run.phase === "blocked" && run.problem ? "consultation-blocked" :
    !finished.includes(run.phase) || !run.closed ? "consultation-interrupted" : "consultation-blocked";
  const action = guidance(reason, { project: run.project, id: run.id, directory, digest: run.packetDigest });
  return { reason, ...action, instruction: reason === "consultation-blocked" && run.problem ? `${run.problem} ${action.instruction}` : action.instruction };
}

export function consultationInbox(directory: string) {
  const run = loadDiscussion(directory);
  return { phase: run.phase, ...consultationExit(run, directory, observedController(run, directory)) };
}

export function readyProposal(directory: string, project: string, digest: string) {
  const run = loadDiscussion(directory);
  if (run.project !== project || run.phase !== "awaiting-go" || !run.packetDigest || run.packetDigest !== digest) throw new Error("Only the current decision-ready proposal can be approved. Read status and resolve decisions first.");
  if (!run.closed) throw new Error("Close the completed deliberation pane before approving execution.");
  const packet = join(directory, "deliberation", String(run.revision), "packet");
  const proposal = assertProposalPacket(project, packet, digest);
  if (!proposal.brief || proposal.questions.length) throw new Error("Proposal still requires a human decision.");
  const request: Request = JSON.parse(readFileSync(join(packet, "request.json"), "utf8"));
  const sage = validateSage(JSON.parse(readFileSync(join(packet, "sage.json"), "utf8")));
  const decisions = {
    preserve: proposal.preserve,
    sageResponses: proposal.sageResponses.filter((response) => response.action === "adopted").map((response) => ({
      ...response, issue: sage.issues.find((issue) => issue.id === response.issueId)!,
    })),
    tools: proposal.tools,
    skills: proposal.skills,
    mcp: proposal.mcp,
  };
  return { brief: { ...proposal.brief, ...proposalSelection(proposal) }, inputs: join(packet, "sources"), trial: request.trial, approval: { digest, decisions } };
}

function exitText(reason: "consultation-interrupted" | "consultation-blocked" | "consultation-decision" | "consultation-ready" | "controller-running" | "controller-unknown", run: Discussion, directory: string) {
  const action = guidance(reason, { project: run.project, id: run.id, directory });
  return { instruction: action.instruction, command: action.command, text: `${action.instruction}\n${action.command}` };
}

async function recoverConsultation(directory: string, project: string) {
  const run = loadDiscussion(directory);
  if (run.project !== project) throw new Error("Deliberation belongs to a different project location.");
  const context = { project, id: run.id, directory };
  const controller = observedController(run, directory);
  if (controller === "running") throw new Error(exitText("controller-running", run, directory).text);
  if (controller === "unknown") throw new Error(exitText("controller-unknown", run, directory).text);
  assertProcessesStopped(join(directory, "deliberation", String(run.revision)));
  if (run.phase === "needs-decision" || run.phase === "awaiting-go") return;
  await transition(directory, async () => {
    const current = loadDiscussion(directory);
    if (current.project !== project) throw new Error("Deliberation belongs to a different project location.");
    if (observedController(current, directory) !== "stopped") throw new Error(guidance("controller-unknown", context).instruction);
    assertProcessesStopped(join(directory, "deliberation", String(current.revision)));
    if (!finished.includes(current.phase)) {
      current.phase = "blocked";
      current.problem = guidance("consultation-interrupted", context).instruction;
      current.retryable = current.modelStarted !== true;
    }
    try { closePane(current); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith("herdr pane get") && !message.startsWith("herdr pane process-info") && !message.startsWith("hc get")) throw error;
      current.closed = true;
    }
    saveDiscussion(directory, current);
    recordLedger(directory);
  });
}

export async function discussionStatus(directory: string, project: string, command: string) {
  if (command === "close") {
    await transition(directory, async () => {
      const run = loadDiscussion(directory);
      if (run.project !== project || !finished.includes(run.phase)) throw new Error("Only a completed deliberation can be closed.");
      closePane(run); saveDiscussion(directory, run);
      console.log("Closed the completed deliberation's shell pane.");
    });
    return;
  }
  if (command === "resume") await recoverConsultation(directory, project);
  const run = loadDiscussion(directory);
  if (run.project !== project) throw new Error("Deliberation belongs to a different project location.");
  let integrity = run.packetDigest ? "valid" : "pending";
  let problem = run.problem;
  const packet = join(directory, "deliberation", String(run.revision), "packet");
  try { if (run.packetDigest) assertProposalPacket(project, packet, run.packetDigest); }
  catch (error) { integrity = "invalid"; problem = error instanceof Error ? error.message : String(error); }
  const controller = observedController(run, directory);
  const ready = run.phase === "needs-decision" || run.phase === "awaiting-go";
  const action = integrity === "invalid" ? guidance("consultation-blocked", { project, id: run.id, directory }) : consultationExit(run, directory, controller);
  const instruction = action.instruction, next = action.command;
  const reconcile = ready ? undefined : next;
  const failure = readFailure(directory);
  console.log(JSON.stringify({ kind: "deliberation", id: run.id, revision: run.revision, phase: run.phase, controller, integrity, digest: integrity === "valid" ? run.packetDigest : undefined, pane: run.pane, closed: run.closed ?? false, problem, reconciliation: reconcile, instruction, next, failure, retryable: run.retryable === true, report: existsSync(join(packet, "proposal.md")) ? join(packet, "proposal.md") : undefined, map: join(directory, "mapa.html"), warnings: run.warnings }, null, 2));
  if (integrity === "invalid" || run.phase === "blocked" || (!finished.includes(run.phase) && controller !== "running")) process.exitCode = 1;
}

function releaseDispatch(directory: string, createdDirectory: boolean, prior: { bytes: Buffer; revision: number } | undefined) {
  if (createdDirectory) {
    if (existsSync(join(directory, "run.json")) || existsSync(join(directory, "execution.claim"))) return false;
    rmSync(directory, { recursive: true, force: true });
    return true;
  }
  if (!prior) return false;
  rmSync(join(directory, "deliberation", String(prior.revision + 1)), { recursive: true, force: true });
  rmSync(join(directory, "deliberation", String(prior.revision), "result.json"), { force: true });
  writeFileSync(join(directory, "deliberation.json"), prior.bytes);
  return true;
}

export async function discussionMain(args: string[]) {
  if (args[0] === "_consider") {
    noteStage("identity");
    let directory: string | undefined;
    try {
      if (args[1]) noteDirectory(resolve(args[1]));
      if (args.length !== 3) throw new Error("Internal deliberation requires directory and identity.");
      directory = realpathSync(args[1]!);
      noteStage("load");
      await execute(directory, args[2]!);
    } catch (error) {
      if (directory) recordFailure(directory, error, "identity");
      throw error;
    }
    return;
  }
  noteStage("arguments");
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: {
    id: { type: "string" }, intent: { type: "string" }, models: { type: "string" }, trial: { type: "boolean" }, answer: { type: "string" }, answers: { type: "string" }, feedback: { type: "string" }, refresh: { type: "boolean" },
  } });
  const [command, location = process.cwd()] = positionals;
  if (!["consider", "clarify"].includes(command) || positionals.length > 2 || !values.id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.id)) throw new Error("Use consider|clarify [project] --id stable-outcome-id.");
  const project = realpathSync(resolve(location));
  const directory = join(jobStateRoot(project), values.id);
  noteDirectory(directory);
  if (!herdrContext()) throw new Error("Deliberation requires the current Herdr context: old Herdr (HERDR_ENV=1 + HERDR_SOCKET_PATH) or Herdr app (HC_TERMINAL_ID + HC_TERMINAL_SOCKET); in a Herdr app terminal run without HERDR_* overrides.");
  let initialModels: Request["models"] | undefined;
  let createdDirectory = false;
  if (command === "consider") {
    if (!values.intent?.trim() || !values.models || values.answer !== undefined || values.answers || values.feedback !== undefined || values.refresh) throw new Error("consider requires --intent and --models; replies and review notes belong to clarify.");
    if (existsSync(directory)) throw new Error("Outcome ID already exists. Use resume/status or explicitly clarify; no model was dispatched.");
    initialModels = validateCounselModels(JSON.parse(readFileSync(resolve(values.models), "utf8")), values.trial === true);
    preflightModels(Object.values(initialModels));
    mkdirSync(dirname(directory), { recursive: true });
    mkdirSync(directory);
    createdDirectory = true;
  }
  let committed = false, acquired = false;
  let orphan: Controller | undefined;
  let prior: { bytes: Buffer; revision: number } | undefined;
  try {
    await transition(directory, async () => {
      acquired = true;
      if (existsSync(join(directory, "run.json")) || existsSync(join(directory, "execution.claim"))) throw new Error("Execution has already claimed this outcome; do not rewrite its proposal.");
      let revision = 1;
      let answers: string[] = [];
      let feedback: string[] = [];
      let intent = values.intent!;
      let trial = values.trial === true;
      let modelValue: unknown;
      let previous: Discussion | undefined;
      if (command === "clarify") {
        previous = loadDiscussion(directory);
        const retryable = previous.phase === "blocked" && previous.retryable === true && previous.modelStarted !== true;
        if (previous.project !== project || !finished.includes(previous.phase) || (!previous.closed && !retryable)) throw new Error("Read the previous result and close its completed pane before clarification; active or uncertain work is never replayed.");
        // Q11b: closePane persists closed before the controller dies, so a closed round is refused while its controller is still seen running.
        const observed = observedController(previous, directory);
        if (retryable ? observed !== "stopped" : observed === "running") throw new Error("Controller is not confirmed stopped; do not replay uncertain work.");
        if (values.intent !== undefined || [values.answer !== undefined, values.answers !== undefined, values.feedback !== undefined, values.refresh === true].filter(Boolean).length !== 1) throw new Error("clarify requires exactly one of --answer TEXT, --answers FILE, --feedback TEXT, or --refresh; original intent is preserved.");
        const old: Request = JSON.parse(readFileSync(join(directory, "deliberation", String(previous.revision), "packet/request.json"), "utf8"));
        answers = [...old.answers]; feedback = [...(old.feedback ?? [])]; intent = old.intent; trial ||= old.trial; modelValue = old.models;
        if (values.feedback !== undefined) {
          if (!values.feedback.trim()) throw new Error("An empty coordinator review adds no information.");
          feedback.push(values.feedback);
        } else if (!values.refresh) {
          const answer = values.answer ?? readFileSync(resolve(values.answers!), "utf8");
          if (!answer.trim()) throw new Error("An empty answer is not a user decision.");
          answers.push(answer);
        }
        revision = previous.revision + 1;
      }
      if (command === "clarify" && values.models) modelValue = JSON.parse(readFileSync(resolve(values.models), "utf8"));
      const models = initialModels ?? validateCounselModels(modelValue, trial);
      if (!initialModels) preflightModels(Object.values(models));
      const inspected = Bun.spawnSync([process.execPath, launcher, "inspect", project], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      if (inspected.exitCode !== 0) throw new Error("Cannot obtain the existing launcher's project snapshot.");
      const request: Request = { id: values.id!, project, intent, answers, ...(feedback.length ? { feedback } : {}), models, trial, snapshot: JSON.parse(inspected.stdout.toString()) };
      if (previous) {
        prior = { bytes: readFileSync(join(directory, "deliberation.json")), revision: previous.revision };
        writeFileSync(join(directory, "deliberation", String(previous.revision), "result.json"), JSON.stringify(previous, null, 2) + "\n");
      }
      const round = join(directory, "deliberation", String(revision));
      mkdirSync(join(directory, "deliberation"), { recursive: true }); mkdirSync(round);
      mkdirSync(join(round, "packet")); mkdirSync(join(round, "evidence"));
      const requestBytes = JSON.stringify(request, null, 2) + "\n";
      writeFileSync(join(round, "packet/request.json"), requestBytes);
      const run: Discussion = { version: 1, id: values.id!, project, revision, host: hostname(), socket: herdrContext()!.socket, kingPane: callerPane(), token: randomUUID(), phase: "dispatching", requestDigest: createHash("sha256").update(requestBytes).digest("hex"), updatedAt: new Date().toISOString() };
      saveDiscussion(directory, run);
      const pane = createPane(project, values.id!);
      Object.assign(run, pane);
      orphan = run;
      run.phase = "queued"; saveDiscussion(directory, run);
      rmSync(join(directory, "failure.json"), { force: true });
      committed = true; // A submission may start a controller even if its acknowledgement is lost.
      submitController(run.pane!, [process.execPath, launcher, "_consider", directory, run.token]);
      console.log(JSON.stringify({ id: run.id, revision, phase: "queued", pane: run.pane, state: join(directory, "deliberation.json"), map: join(directory, "mapa.html"), resume: `${entry()} resume ${JSON.stringify(project)} --id ${run.id}` }, null, 2));
    });
  } catch (error) {
    noteStage("dispatch");
    if (existsSync(directory)) recordFailure(directory, error, "dispatch");
    if (!committed && (acquired || !existsSync(join(directory, "transition.claim")))) {
      if (orphan?.pane) {
        try { closePane(orphan); } catch (closeError) { console.error(String(closeError)); }
      }
      if (releaseDispatch(directory, createdDirectory, prior)) console.error("No model process started; the outcome ID was released and can be retried.");
      if (existsSync(directory)) recordFailure(directory, error, "dispatch");
    } else {
      const action = guidance("dispatch-uncertain", { project, id: values.id!, directory });
      console.error(`${action.instruction}\n${action.command}`);
    }
    throw error;
  }
}
