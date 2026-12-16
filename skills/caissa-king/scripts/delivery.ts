import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { archivedInputs, assertCandidate, assertMapsDelivery, assertPacket, copyInputs, hasAutoTenXDocs, loadRun, manifest, requireProof, reviewDisposition, safePath, saveRun, validateBrief, validateModels, validatePreview, validateReview, withLightRoles } from "./outcome.ts";
import { agentJSON, callerPane, closePane, createPane, herdrContext, invokeAgent, observedController, paneIdle, preflightModels, readReportOutcome, retryLabels, runProcess, sameServer, submitController, transition, usesReportTools, validateWorkerTools, workerSkillSettings, workerMcpConfigs, wakeKing } from "./runtime.ts";
import { consultationInbox, discussionStatus, readyProposal } from "./discussion.ts";
import type { Brief, CheckLimit, Models, Run, Review } from "./outcome.ts";
import type { ApprovedProposal } from "./proposal.ts";
import { ancestors, assignUnownedOutputs, collectWorkerNotes, docsPath, queenResultSchema, readyTasks, validateQueenResult, validateWorkerOutcome, validateWorkPlan, workerOutcomeSchema } from "./work.ts";
import type { QueenRefusal, WorkerOutcome, WorkJob, WorkPlan, WorkTask } from "./work.ts";

import { blockState, caissaHome, covers, defaultTimeouts, portable, entry, launcher, object, roles, timeoutMs } from "./shared.ts";
import { candidateDelta, inspectGit, createWorkspace, createTaskWorkspace, mergeTaskCommits, assertCommit, captureCandidate, createCheckout, removeCheckout, assertCleanCheckout, setupWorkspace, workerEnv, catchupTarget, movedOnlyDisjointDocs, withLandLock, landCandidate, assertTargetHead, revertArgs, assertMapsCommits, mapsTip, cherryPickMaps, dirtyPaths } from "./workspace.ts";
import { capabilityPatterns, commitStats, hasWorkerMapNotes, lessonCandidatesSection, mapsAllowed, mapsChanged, mapsHits, mapsSchema, mapsScope, mapsTask } from "./maps.ts";
import type { GitWorkspace, LandResult } from "./workspace.ts";
import { jobChanges, jobStateRoot, pruneJobs } from "./workspace.ts";
import { abortOwnMerge, combineWorkerTips, commitContains, committedTaskResult, currentMergeHead, headCommit, mergeCommit, openTargetMerge, outOfScopePaths, recoverWorkspace, targetHead, unmergedPaths } from "./workspace.ts";
import { archiveEvidence, assertProcessesStopped, processAlive, processStart } from "./recovery.ts";
import { keepTemporary, removeTemporary, temporaryDirectory } from "./temporary.ts";
import { acquireSlot, declaredSlots, freeSlots, holderAt, releaseSlot, withHeavyLock, type SlotHolder } from "./slots.ts";
import { noteDirectory, recordFailure, readFailure } from "./failure.ts";
import { askPlayer, decisionReasons, failureReason, guidance } from "./exits.ts";
import { readEntries, recordLedger } from "./ledger.ts";
import { checkCommands, sameRun, simpleCommands } from "./check-commands.ts";
import { checkGuardEnv, checkGuardMarker } from "./omp-check-guard.ts";
import { mapReminderEnv } from "./omp-report-tools.ts";
import { directionBudget, outlineDeferredFile, projectDirectionBlock } from "./direction.ts";
import { parallelAwarenessBlock, scanLiveJobs } from "./parallel.ts";
import { lessonsWordBudget, selectLessons } from "./lessons.ts";
import { stopJob } from "./stop.ts";
import { removeUntracked, resetTask, taskChanges, workerLeftChanges } from "./workspace.ts";
import { playerReport } from "./work.ts";
import { writeMap } from "./mapa.ts";

// End of an omp worker prompt on a writable worker/docs turn (see omp-report-tools.ts): no status/reason schema, so the model has nothing to mistype.
const reportButtonsGuidance = [
  "Finish ONLY by calling one tool, once, as your last action after commits and checks; then stop: no more tools, no more text.",
  "- `oddaj_gotowe(report, realRun, selfCheck)`: the work is done. report: what changed, decisions, what was not verified, services left running; concise, up to about 1500 characters, details live in commits and files. realRun: {status: tak|nie|nie dotyczy, details: one sentence}. selfCheck: 1-3 steps for the player.",
  "- `oddaj_blokade(report, reason)`: you cannot resolve a blocker (product decision, result scope, secrets or permissions, irreversible step). reason: why and what is missing. Use one `oddaj_*` call per message; if `oddaj_gotowe` is rejected, correct its arguments and call it again, not `oddaj_blokade`.",
  "Only if neither tool is in your tool list, end with one JSON object with the same fields; status is `ready` or `blocked`, reason is null when ready.",
].join("\n");

// interview-model-steps-r3 (client-app, 2026-11-03): omp rejected oddaj_gotowe as invalid JSON (__parseError, "position 1605"), three times in one call.
// The report turn names the parse error instead of repeating "no report"; the controller never repairs the JSON itself.
export function parseErrorHint(directory: string, label: string): string {
  const stdout = [`${label}-timeout`, `${label}-fallback`, `${label}-noprewalk`, label].map((name) => { try { return readFileSync(join(directory, "evidence", `${name}.stdout`), "utf8"); } catch { return ""; } }).find(Boolean) ?? "";
  const position = [...stdout.matchAll(/oddaj_gotowe.{0,40}?(?:__parseError|not valid JSON).{0,80}?position (\d+)/g)].at(-1)?.[1];
  return position ? `\nTwoje oddaj_gotowe miało niepoprawny JSON (pozycja ${position}); oddaj teraz raport JSON według schematu z krótkim report, bez cudzysłowów w treści.` : "";
}
// obsada-prostsza/ui (client-app, 2026-11-10): omp rejected oddaj_gotowe as invalid JSON (__parseError) twice, so the worker pressed oddaj_blokade with a placeholder
// ("Nie dotyczy, wysłano gotowe"); the job ended worker-blocked although the work was done. A rejected ready call earlier in the same call's stdout means the model wanted to finish.
export function rejectedReadyCall(directory: string, label: string): boolean {
  const stdout = retryLabels(label).map((name) => { try { return readFileSync(join(directory, "evidence", `${name}.stdout`), "utf8"); } catch { return ""; } }).find(Boolean) ?? "";
  return stdout.split("\n").some((line) => {
    if (!line.startsWith('{"type":"tool_execution_start"')) return false;
    try { const event = JSON.parse(line); return event.toolName === "oddaj_gotowe" && typeof event.args?.__parseError === "string"; }
    catch { return false; }
  });
}
// A missing report never sinks work the worker left (2026-11-03): the controller declares ready itself and the checks and the arbiter judge the candidate.
export function fallbackOutcome(run: Run, label: string, problem: string, changed: boolean): WorkerOutcome {
  const cause = problem.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!changed) throw new Error(`Worker nie oddał raportu i nie zostawił zmian (${cause}); zobacz evidence/${label}.stdout.`);
  warn(run)(`${label}: raport workera nie dotarł, kontroler przyjął jego zmiany jako ready bez raportu; ocenią je checki i arbiter.`);
  return {
    status: "ready", reason: null,
    report: `Raport workera nie dotarł (${cause}), więc kontroler przyjął jego zmiany bez raportu; przebieg jest w evidence/${label}.stdout.`,
    realRun: { status: "nie", details: "raport workera nie dotarł; weryfikują checki kontrolera i arbiter" },
    selfCheck: ["Przejrzyj diff kandydata i wyniki checków."],
  };
}

function measure(run: Run, stage: keyof NonNullable<Run["metrics"]>["stages"], started: number) {
  if (run.metrics) run.metrics.stages[stage] = (run.metrics.stages[stage] ?? 0) + performance.now() - started;
}
function candidateScope(run: Run, brief: Brief, base: string, candidate: string, adopted?: string): string[] {
  const taskExtras = new Set(run.work?.jobs.flatMap((job) => job.outOfScope ?? []) ?? []);
  return outOfScopePaths(run.project, base, candidate, [], adopted)
    .filter((path) => taskExtras.has(path) || !brief.outputs.some((output) => covers(output, path)));
}
function finishMetrics(run: Run) {
  if (run.metrics) run.metrics.totalMs = Date.now() - Date.parse(run.metrics.startedAt);
}
// The total is wall time since approval at every save: the report at controller start froze it at ~1 s, and a stopped job kept that
// (client-app staffing-minimums-and-request-window, 2026-10-22: totalMs 1250 after ~57 min).
function saveMetrics(directory: string, run: Run) {
  finishMetrics(run);
  const latest = loadRun(directory);
  if (latest.token !== run.token) return;
  latest.metrics = run.metrics;
  saveRun(directory, latest);
}
async function setup(directory: string, run: Run, brief: Brief, workspace: string, label: string) {
  const started = performance.now();
  const warm = existsSync(join(run.project, "node_modules"));
  try { await setupWorkspace(run.project, workspace, brief, join(directory, "evidence"), label); }
  finally {
    if (run.metrics) run.metrics.stages[warm ? "setupWarmMs" : "setupColdMs"] += performance.now() - started;
    saveMetrics(directory, run);
  }
}
const terminalPhases = ["complete", "triage", "blocked"];
// S-04/S-05 day-off (client-app): light theme and interactive states the brief never provided cost two correction rounds before triage.
const briefDefectRule = "Only on a failed criterion workers cannot pass because the brief lacks what its proof needs (a theme, state, path, seed or check): one sentence naming what the brief must add.";
export const reviewSchema = (digest: string, brief: Brief) => ({
  type: "object", additionalProperties: false, required: ["candidate", "verdict", "criteria"],
  properties: {
    candidate: { type: "string", enum: [digest] }, verdict: { type: "string", enum: ["PASS", "FAIL"] },
    criteria: { type: "array", minItems: brief.acceptance.length, maxItems: brief.acceptance.length, items: { type: "object", additionalProperties: false, required: ["id", "passed", "evidence"], properties: { id: { type: "string", enum: brief.acceptance.map((criterion) => criterion.id) }, passed: { type: "boolean" }, evidence: { type: "string", minLength: 1 }, briefDefect: { type: "string", minLength: 1, description: briefDefectRule } } } },
  },
});

// The repo keeps the preview recipe, so the king does not retype it from memory (F-02 app-shell-and-design-tokens: no recipe, the player got the wrong port).
const recipeFile = "caissa-preview.json";
const previewHolder = `caissa preview ${process.pid}`; // Not a job ID: its slot lives as long as this process; two previews never share one.
function repoRecipe(project: string, sha = headCommit(project)): Brief["preview"] {
  const shown = Bun.spawnSync(["git", "-C", project, "show", `${sha}:${recipeFile}`], { stdout: "pipe", stderr: "pipe" });
  if (shown.exitCode !== 0) return undefined;
  try { return { ...validatePreview(JSON.parse(shown.stdout.toString())), source: `${recipeFile}@${sha}` }; }
  catch (error) { throw new Error(`${recipeFile} w ${sha.slice(0, 7)}: ${error instanceof Error ? error.message : String(error)}`); }
}
// `caissa preview` tries the whole working tree (ignored files aside) as a commit built through a temporary index, without touching refs,
// the index or the stash, so the player accepts the screenshots before the commit (T97: the king amended main twice; T103: recipe and login script changed together).
function workingSnapshot(project: string): string {
  const temporary = temporaryDirectory("caissa-index-");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", project, "-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, GIT_INDEX_FILE: join(temporary, "index") }, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString().trim()}`);
    return result.stdout.toString().trim();
  };
  try {
    git("read-tree", "HEAD"); git("add", "-A");
    const tree = git("write-tree");
    return tree === git("rev-parse", "HEAD^{tree}") ? headCommit(project) : git("commit-tree", tree, "-p", "HEAD", "-m", "caissa preview: working tree");
  } finally { removeTemporary(temporary); }
}
// brief.preview wins; a UI job without it takes the recipe from the target HEAD.
function withRecipe<T extends Brief>(project: string, brief: T): T {
  if (brief.preview || !brief.tools?.includes("browser")) return brief;
  const preview = repoRecipe(project);
  return preview ? { ...brief, preview } : brief;
}

// T123: with a 10x plan in inputs the worker gets the 10x craft core and the project's lessons verbatim; T120 showed workers do not open skill files they are only pointed to.
const tenXCore = () => join(process.env.HOME || homedir(), ".claude/skills/10x-goal-implement/references/implementation-discipline.md");
function assertTenX(brief: Brief, _tree: string): boolean {
  if (!brief.inputs.some((path) => /(^|\/)context\/changes\/[^/]+\/plan\.md$/.test(path))) return false;
  if (!existsSync(tenXCore())) throw new Error(`Odmowa przed modelami: brief ma plan 10x, a brakuje rdzenia ${tenXCore()}. Zainstaluj skille 10x i ponów deliver.`);
  return true;
}
export function tenXGuidance(brief: Brief, tree: string, lessons = selectLessons(tree, brief).text): string {
  if (!assertTenX(brief, tree)) return "";
  // Caissa's precedence comes after the core and lessons, which tell the worker to stop on structural mismatch (Grok council 2026-10-25).
  return `\n\n## Rdzeń 10x\n\n${readFileSync(tenXCore(), "utf8")}` + (lessons ? `\n\n## Lekcje projektu (context/foundation/lessons.md)\n\n${lessons}` : "") +
    "\n\n## Progress\n\nPrzed archiwizacją albo oddaniem fazy każdy krok `## Progress` jest `[x]` z SHA commitu albo przemianowany na `pominięte: <powód>` (np. pokryte przez check X, zrzut Y, wymaga człowieka) i odhaczony. Krok o mapach (`context/map`, `context/domain`, `AGENTS.md`) to `pominięte: mapy robi pion`.\n\n## Pierwszeństwo\n\nPrzy sprzeczności rdzenia albo lekcji z Caissą wygrywa Caissa: niezgodność strukturalna spoza powodów `blocked` z worker.md to decyzja według Celu, zapisana w raporcie.";
}

// S-32 and S-35 (client-app, 2026-10-30): briefs said "test:race twice in a row" and workers ran the full suite 5 and 7 times (~43% of the job),
// although worker.md left full tests to the controller. This section goes into every worker prompt and outranks the brief (player, 2026-10-31).
// Quick checks stay allowed once before the report: without them round 0 came back with a red lint (F-01/F-02, see execution.md).
const quickCheck = (name: string) => /lint|typ|tsc|check|build|format|fmt/i.test(name) && !/test|e2e|smoke|race|spec/i.test(name);
export function checksGuidance(brief: Brief, red: string[] = [], limits?: Run["checkLimits"]): string {
  // Q23: the worker sees the limit the controller applies (brief, stage default or raised), in exact units: 562 s, not "9 min" = 540 s.
  const checks = brief.checks.map((check, index) => [check, checkLimit({ checkLimits: limits }, brief, index)] as const).map(([check, ms]) => `\`${check.name}\` (do ${ms % 60_000 ? `${seconds(ms)} s` : `${ms / 60_000} min`})`).join(", ");
  const once = brief.checks.flatMap((check) => red.includes(check.name) ? [`\`${check.name}\` (czerwony w poprzedniej rundzie, po poprawce)`] : quickCheck(check.name) ? [`\`${check.name}\` (przed raportem)`] : []);
  return "\n\n## Checki i testy\n\n" + (checks ? `Po rundzie kontroler puszcza checki briefu: ${checks}. ${once.length ? `W całości najwyżej raz: ${once.join(", ")}. Poza tym tylko` : "Nie uruchamiaj ich w całości, tylko"} testy celowane swojej zmiany (plik, scenariusz, filtr). To ma pierwszeństwo przed briefem: polecenie powtarzania checków nie obowiązuje.\n\n` : "") +
    "Każda reguła ma jeden test w najtańszej warstwie, która ją realnie wykonuje; wyższa warstwa sprawdza tylko swój szew; bez testów samych tekstów. Test bazy tylko wtedy, gdy przedmiotem jest sama baza (constraint, transakcja, blokada, wyścig, idempotencja przy powtórce), nigdy żeby pokazać, że wiersz się zapisał; izoluj go świeżymi ID, nie czyszczeniem tabel.\n\n" +
    "Test usuń albo przepisz, gdy nie padnie przy zepsutym zachowaniu (sprawdza mock, powtarza implementację), zależy od czasu (stały sleep zamiast czekania na stan), od kolejności albo danych innego testu, od wnętrza (prywatne funkcje, liczba wywołań, kształt zapytania) zamiast wyniku albo potrzebuje retry. Niestabilny test to czerwony test: napraw przyczynę, nie dodawaj retry. Istniejące testy poza zakresem zmiany zostają.\n" +
    (brief.tools?.includes("browser") ? `\n${browserGuidance}\n` : "");
}
// S-30 weekly-full-reading (client-app, 2026-10-31): the brief asked the worker for light × dark screens and it made 35 PNG beside the controller's 10,
// while the arbiter judges visuals only on the controller's. Here, not in the brief, so it outranks the brief like the rest of the section.
const browserGuidance = "Przeglądarka: sprawdź tylko, że zmienione ekrany renderują się bez błędu i bez surowego klucza albo komunikatu, dialogi i stany interaktywne się otwierają, a na 390 px strona nie przewija się w poziomie. Jeden motyw, jedna szerokość, każdy check raz; zrzut tylko tam, gdzie pokazuje coś, czego DOM nie pokaże. Macierz motyw × szerokość robi kontroler z podglądu, także gdy brief każe ją workerowi.";
// Full check runs in omp bash calls (only omp logs tool_execution_start); a call the check guard blocked (omp-check-guard.ts) ran nothing.
export function fullCheckRuns(stdout: string, checks: Brief["checks"]): { check: string; command: string; count: number }[] {
  const events = stdout.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const blocked = new Set(events.filter((event) => event?.type === "tool_execution_end" && JSON.stringify(event.result ?? "").includes(checkGuardMarker)).map((event) => event.toolCallId));
  const commands = events.flatMap((event) => event?.type === "tool_execution_start" && event.toolName === "bash" && typeof event.args?.command === "string" && !blocked.has(event.toolCallId) ? simpleCommands(event.args.command) : []);
  return checks.flatMap((check) => checkCommands(check).map((command) => ({ check: check.name, command, count: commands.filter((run) => sameRun(run, command)).length }))).filter((row) => row.count);
}
// Measurement never breaks the worker call: an unreadable log only leaves a warning.
export function noteFullChecks(directory: string, run: Run, brief: Brief, task: string) {
  if (!run.metrics) return;
  try {
    // Every call of this round's assignment: the first, its rate-limit fallback, transport retry or timeout continuation.
    const logs = ["", "-fallback", "-transport", "-timeout"].map((suffix) => join(directory, "evidence", `worker-${run.attempt}-${task}${suffix}.stdout`)).filter((path) => existsSync(path));
    const rows = logs.length ? fullCheckRuns(logs.map((path) => readFileSync(path, "utf8")).join("\n"), brief.checks).map((row) => ({ task, attempt: run.attempt, ...row })) : [];
    run.metrics.workerFullChecks = [...(run.metrics.workerFullChecks ?? []).filter((row) => row.task !== task || row.attempt !== run.attempt), ...rows];
  } catch (error) { warn(run)(`pomiar pełnych checków workera ${task} pominięty: ${error instanceof Error ? error.message : String(error)}`); }
}
// One full run is allowed (a quick check before the report, a check red in the previous round), so only repeats reach the king.
function fullCheckLines(run: Run): string[] {
  return (run.metrics?.workerFullChecks ?? []).filter((row) => row.count > 1).map((row) => `worker ${row.task}${row.attempt ? ` w rundzie ${row.attempt}` : ""} puścił \`${row.command}\` z checka ${row.check} ${row.count} razy`);
}

// T488 (B): baseline and checks (lint 2.4-4.4 GB) run one at a time on the machine; a waiting job says so once on stderr.
const heavy = <T>(action: () => Promise<T>) => withHeavyLock(join(caissaHome(), "heavy.lock"), action, (owner) => console.error(`Czekam na ciężki krok innego joba na tej maszynie (${owner}); baseline i checki idą po kolei, żeby nie zabrakło pamięci.`));

async function preflight(models: Run["models"], brief: Brief, project: string) {
  assertTenX(brief, project);
  // A stale recipe or a Playwright without its Chromium would show up only as a red check after the worker (F-02 app-shell-and-design-tokens; Grok, zlecenie 41: chromium_headless_shell-1208 missing).
  if (brief.preview) {
    const trial = await previewTrial(project, brief.preview, brief.setup);
    removeTemporary(trial.directory);
    if (trial.failure) throw new Error(`Odmowa przed modelami: przepis podglądu (${brief.preview.source ?? "brief"}) nie działa na HEAD celu: ${trial.failure}\nSprawdź po poprawce: ${entry()} preview ${JSON.stringify(project)}${brief.preview.source ? "" : " --brief PLIK"}`);
  }
  validateWorkerTools(models.worker, brief.tools);
  workerSkillSettings(models.worker, project, brief.skills);
  workerMcpConfigs(models.worker, project, brief.mcp);
  const code = brief.outputs.find((path) => /\.(?:[cm]?[jt]sx?|pyi?|rb|php|go|rs|c|cc|cpp|cxx|h|hh|hpp|hxx|cs|fs|fsx|java|kt|kts|scala|swift|m|mm|dart|zig|lua|pl|pm|r|ex|exs|erl|hrl|clj|cljs|cljc|vue|svelte|html?|css|scss|sass|less|sql|sh|bash|zsh|ps1)$/i.test(path));
  if (code && !brief.checks.length) throw new Error(`Code output ${code} requires at least one executed verification check; checks cannot be empty at deliver.`);
  preflightModels(Object.values(models));
  for (const check of brief.checks) {
    if (!check.argv[0].includes("/") && !Bun.which(check.argv[0])) throw new Error(`Missing verification command: ${check.argv[0]}`);
  }
  // Q23: the baseline runs under the ceiling, so a HEAD slower than the brief limit on this machine is still measured instead of refused.
  const sha = headCommit(project), { red, durations } = await heavy(() => baselineChecks(project, brief, sha, brief.checks, (check) => checkLimitCeiling(briefCheckLimit(brief, check))));
  if (red) throw new Error(baselineRefusal(red, sha));
  const limits = Object.fromEntries(durations.flatMap(({ index, ms }) => {
    const briefMs = briefCheckLimit(brief, brief.checks[index]!), effectiveMs = raisedCheckLimit(briefMs, ms);
    return effectiveMs ? [[index, { briefMs, baselineMs: Math.round(ms), effectiveMs }]] : [];
  })) as Record<number, CheckLimit>;
  return Object.keys(limits).length ? limits : undefined;
}
// Q23 (K2 2026-11-29/30): the brief limit is a model's number tuned on one machine (Mac lint 71 s median, limit 300 s); a slower machine ran the same lint
// in 281 s and timed out in 3/27 runs. The job gives each check twice its time on the target HEAD of this machine, never below the brief, at most
// max(brief, default 45 min) — what every brief without timeoutMs already gets. Decision Z1 = A (coordinator, 2026-11-30): no new "go", the limit is no criterion.
export const briefCheckLimit = (brief: Brief, check: Brief["checks"][number]) => timeoutMs(check.timeoutMs ?? brief.timeouts?.checkMs, defaultTimeouts.checkMs);
export const checkLimitCeiling = (briefMs: number) => Math.max(briefMs, defaultTimeouts.checkMs);
export function raisedCheckLimit(briefMs: number, baselineMs: number): number | undefined {
  const effectiveMs = Math.min(Math.ceil(2 * baselineMs / 1000) * 1000, checkLimitCeiling(briefMs));
  return effectiveMs > briefMs ? effectiveMs : undefined;
}
// Q23 obalacz (Sol): run.json is read by the program, and a broken entry made 1 ms (below the brief), 2147483647 ms (~25 days past the ceiling) or "575000"
// (runProcess refuses, resume repeats it). Only a safe integer in [brief, max(brief, 45 min)] counts; anything else is the brief, like a run without the field.
const storedCheckLimit = (run: Pick<Run, "checkLimits">, brief: Brief, index: number): number | undefined => {
  const briefMs = briefCheckLimit(brief, brief.checks[index]!), ms: unknown = (run.checkLimits as unknown as Record<number, { effectiveMs?: unknown } | null> | undefined)?.[index]?.effectiveMs;
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms >= briefMs && ms <= checkLimitCeiling(briefMs) ? ms : undefined;
};
export const checkLimit = (run: Pick<Run, "checkLimits">, brief: Brief, index: number) => storedCheckLimit(run, brief, index) ?? briefCheckLimit(brief, brief.checks[index]!);
// Drops broken entries from run state with one warning, so resume does not carry them on; true when run changed and needs saving.
export function sanitizeCheckLimits(run: Run, brief: Brief): boolean {
  if (run.checkLimits === undefined) return false;
  const raw: unknown = run.checkLimits, kept: Record<number, CheckLimit> = {};
  brief.checks.forEach((_, index) => { if (storedCheckLimit(run, brief, index) !== undefined) kept[index] = run.checkLimits![index]!; });
  const dropped = object(raw) ? Object.keys(raw).filter((key) => !Object.hasOwn(kept, key)) : brief.checks.map((_, index) => String(index));
  if (!dropped.length && object(raw)) return false;
  run.checkLimits = Object.keys(kept).length ? kept : undefined;
  const names = [...new Set(dropped.map((key) => brief.checks[Number(key)]?.name ?? `#${key}`))].join(", ");
  (run.warnings ??= []).push(`Ostrzeżenie: zapisany limit checków ${names} w run.json jest uszkodzony albo poza przedziałem [limit z briefu, max(limit z briefu, 45 min)]; job używa limitu z briefu.`);
  return true;
}
function checkLimitWarnings(brief: Brief, limits: Record<number, CheckLimit>): string[] {
  return Object.entries(limits).map(([index, limit]) => `Limit checka ${brief.checks[Number(index)]?.name}: ${seconds(limit.briefMs)} s → ${seconds(limit.effectiveMs)} s (na HEAD celu ${seconds(limit.baselineMs)} s, ${Math.round(100 * limit.baselineMs / limit.briefMs)}% limitu z briefu, na tej maszynie).`);
}
// Q23 (K2 2026-11-29/30): client-app lint ran 281 s of a 300 s brief limit and timed out in 3/27 runs; a timeout here said "main is red, fix main".
// A timeout is the limit of this machine, never a red verdict.
export function baselineRefusal(red: BaselineRed, sha: string): string {
  const tail = `Ogon wyjścia:\n${red.tail || "(pusto)"}`;
  if (red.timeoutMs !== undefined) return `Odmowa przed modelami: check ${red.name} przekroczył limit ${seconds(red.timeoutMs)} s na HEAD celu (${sha.slice(0, 7)}): to limit tej maszyny, nie czerwony main. Podnieś timeoutMs checka w briefie i ponów deliver. ${tail}`;
  return `Odmowa przed modelami: check ${red.name} jest czerwony (exit ${red.exit}) na HEAD celu (${sha.slice(0, 7)}). ${tail}\nMain jest czerwony przed jobem — napraw na main i ponów deliver. Check, który zazieleni dopiero ten job, oznacz w briefie "new": true.`;
}
const seconds = (ms: number) => Math.round(ms / 100) / 10;

export const queenPlanningInputBudget = 48 * 1024;

function validUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function approvedInputFiles(root: string, inputs: string[]): { path: string; bytes: Buffer }[] {
  return inputs.map((input) => {
    const path = safePath(input);
    const source = join(root, path);
    let info;
    try { info = lstatSync(source); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Input must be an explicit regular file inside the project: ${path}`);
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Input must be an explicit regular file inside the project: ${path}`);
    return { path, bytes: readFileSync(source) };
  });
}



export function queenPlanningPrompt(directory: string, inputs: string[], packet: string, budget = queenPlanningInputBudget, extraContext = ""): { prompt: string; inlinedBytes: number } {
  const files = approvedInputFiles(join(directory, "approved/inputs"), inputs);

  let inlinedBytes = 0;
  const inlined: string[] = [];
  const deferred: string[] = [];
  for (const file of files) {
    if (inlinedBytes + file.bytes.length > budget || file.bytes.includes(0) || !validUtf8(file.bytes)) {
      deferred.push(outlineDeferredFile(file.path, file.bytes));
      continue;
    }
    const text = file.bytes.toString("utf8");
    inlinedBytes += file.bytes.length;
    inlined.push(`### ${file.path}\n${text.endsWith("\n") ? text : `${text}\n`}`);
  }
  const bodies = inlined.length > 0 ? inlined.join("\n") : "(no approved inputs)";
  const extra = extraContext.trim();
  const gitLine = "Git execution is active. Each task gets its own branch and worktree from the job base plus committed ancestors. The task ID integration is reserved. Do not inspect that worktree.";
  const prompt = [
    "Approved outcome:",
    packet,
    "",
    `Planning input budget: ${budget} bytes. Inlined: ${inlinedBytes}. Tools: none.`,
    "Planning inputs (authoritative snapshot; not a license to explore):",
    bodies,
    "Inputs not inlined (assign workers to read these paths in their worktrees):",
    deferred.join("\n") || "(none)",
    ...(extra ? ["", extra, ""] : []),
    "Do not call any tools, including MCP tools. Do not read, search, execute commands, or glob any directory.",
    gitLine,
    "Plan one to eight tasks with explicit dependencies; at most two workers run concurrently.",
    "Give each output exactly one owner. Dependencies must name task IDs, not paths. Return a blocked refusal with reason and missing prerequisites instead of inventing a plan when execution is not feasible. Do not add requirements or execute work.",
    `Return ONLY JSON matching:\n${JSON.stringify(queenResultSchema)}`,
  ].join("\n");
  return { prompt, inlinedBytes };
}

async function invoke(directory: string, run: Run, role: "queen" | "arbiter", prompt: string, cwd: string, schema: object, limit?: number, retry = 0): Promise<string> {
  return invokeAgent({
    directory, label: `${role}-${evaluationLabel(run)}${retry ? "-retry" : ""}`, model: run.models[role], role, cwd,
    instructions: readFileSync(join(roles, `${role}.md`), "utf8") + "\n\n" + prompt,
    schema, tools: role === "queen" ? "none" : "default", timeoutMs: run.models[role].timeoutMs ?? limit,
    onUsage: (usage) => { run.metrics?.usage.push({ role, attempt: run.attempt, ...usage }); },
    onStart: () => { run.modelStarted = true; saveRun(directory, run); }, onWarning: warn(run, directory),
  });
}
// With a directory the warning lands on disk at once: a transport retry may wait up to 16 min before the next save (Q6).
const warn = (run: Run, directory?: string) => (warning: string) => { (run.warnings ??= []).push(warning); if (directory) saveRun(directory, run); };

async function invokeValidated<T>(directory: string, run: Run, role: "queen" | "arbiter", prompt: string, cwd: string, schema: object, validate: (value: unknown) => T, limit?: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const raw = await invoke(directory, run, role, prompt, cwd, schema, limit, attempt);
    try { return validate(agentJSON(raw, run.models[role])); }
    catch (error) {
      if (attempt) throw error;
      prompt = `Your previous response failed validation: ${error instanceof Error ? error.message : String(error)}\nReturn a corrected JSON object matching the supplied schema.\n\n${prompt}`;
    }
  }
}


// Only the controller's screenshots of this evaluation are evidence; worker screenshots stay its working material (F-03 client-app phase 5: one was faked).
const screenshots = (directory: string, label: string) => {
  const screens = join(directory, "evidence", `screens-arbiter-${label}`);
  return existsSync(screens) ? readdirSync(screens).sort().map((name) => join(screens, name)) : [];
};

function approvedDecisions(directory: string): string {
  const path = join(directory, "approved/proposal.json");
  if (!existsSync(path)) return "";
  const { digest, decisions } = JSON.parse(readFileSync(path, "utf8"));
  return `\n\nApproved proposal decisions (authoritative; proposal packet SHA-256 ${digest}):\n${JSON.stringify(decisions)}\n`;
}


function assertWork(directory: string, run: Run, brief: Brief): WorkPlan | undefined {
  if (!run.work) return;
  if (manifest(join(directory, "allocation")).digest !== run.work.planDigest) throw new Error("Worker allocation changed; refusing to dispatch or accept results.");
  const plan = validateWorkPlan(JSON.parse(readFileSync(join(directory, "allocation/plan.json"), "utf8")), brief);
  for (const job of run.work.jobs) {
    if (job.phase !== "complete") continue;
    if (!run.git || !job.resultCommit || !job.resultTree) throw new Error(`Missing committed worker result: ${job.id}`);
    assertCommit(run.project, job.resultCommit, job.resultTree);
  }
  return plan;
}


// The arbiter cites bare file names (index.astro:24, tokens.css:119), so evidence matches an output by full path, path suffix or a file inside it
// (F-02 app-shell-and-design-tokens: one lint FAIL sent all 3 tasks into package.json and a merge conflict; S-03: an a-ui FAIL reran 4 tasks).
// undefined: nothing matched, so every task corrects.
export function correctionOwners(plan: WorkPlan, review: Review): string[] | undefined {
  const owners = new Set<string>();
  for (const criterion of review.criteria.filter((criterion) => !criterion.passed && !criterion.briefDefect)) {
    const cited = criterion.evidence.match(/[\w@.-]+(?:\/[\w@.-]+)*\.\w+/g) ?? [];
    for (const task of plan.tasks) if (task.instructions.split(/[^a-zA-Z0-9_-]+/).includes(criterion.id) ||
      task.outputs.some((output) => criterion.evidence.includes(output) || cited.some((path) => output.endsWith(`/${path}`) || path.startsWith(`${output}/`)))) owners.add(task.id);
  }
  return owners.size ? [...owners] : undefined;
}

const sourceLikeUntracked = /\.(?:ts|tsx|js|jsx|mjs|astro|md|sql|css|html|py)$/i;
export function removedSourcesWarning(log: string, removed: string[]): string | undefined {
  if (!removed.length) return undefined;
  const listed = removed.slice(0, 8).join(", ") + (removed.length > 8 ? ` (+${removed.length - 8})` : "");
  return `Kontroler usunął nieśledzone pliki źródłowe spoza outputs (${log}): ${listed}. Jeśli są potrzebne, dopisz je do outputs albo zacommituj w zadaniu.`;
}
function cleanupUntracked(git: GitWorkspace, cleanupPath: string, scope: string[], run: Run): string[] {
  const committed = removeUntracked(git, cleanupPath, scope);
  try {
    const data = JSON.parse(readFileSync(cleanupPath, "utf8")) as { removed?: unknown };
    const removedSources = Array.isArray(data.removed)
      ? data.removed.filter((item): item is string => typeof item === "string" && sourceLikeUntracked.test(item))
      : [];
    const warning = removedSourcesWarning(basename(cleanupPath), removedSources);
    if (warning && !(run.warnings ?? []).includes(warning)) (run.warnings ??= []).push(warning);
  } catch { /* unreadable cleanup log never blocks capture */ }
  return committed;
}

async function executeGitWorkers(directory: string, run: Run, brief: Brief, plan: WorkPlan, correction: string): Promise<void> {
  if (!run.git || !run.work) throw new Error("Missing Git worker allocation.");
  if (plan.tasks.some((task) => task.id === "integration")) throw new Error("Task ID integration is reserved for the Git integration branch.");
  const integration = run.git, work = run.work;
  const integrationStart = run.integrationStart ?? run.candidateSha ?? integration.baseSha;
  run.integrationStart = integrationStart; saveRun(directory, run);
  const jobs = work.jobs.filter((job) => job.attempt === run.attempt);
  for (const task of plan.tasks) if (!jobs.some((job) => job.id === task.id)) {
    const job: WorkJob = { id: task.id, attempt: run.attempt, phase: "waiting", workspace: "" };
    jobs.push(job); work.jobs.push(job);
  }
  // The previous round's red checks, named in the worker prompt as the one full rerun allowed after the fix.
  const red = run.attempt ? (run.redChecks ?? []).map((check) => check.replace(/ \(exit [^)]*\)$/, "")) : [];
  run.phase = "worker"; run.verdict = undefined; run.redChecks = undefined;
  saveRun(directory, run);
  const completed = new Set(jobs.filter((job) => job.phase === "complete").map((job) => job.id));
  const started = new Set(completed);
  const running = new Map<string, Promise<void>>();
  const cancellation = new AbortController();
  let siblingTimer: NodeJS.Timeout | undefined;
  function sources(tasks: WorkTask[]) {
    return tasks.map((task) => {
      const job = jobs.find((job) => job.id === task.id);
      if (job?.phase !== "complete" || !job.resultCommit) throw new Error(`Dependency has no committed result: ${task.id}`);
      return { id: task.id, commit: job.resultCommit };
    });
  }
  async function dispatch(task: WorkTask) {
    const job = jobs.find((job) => job.id === task.id)!;
    const conflict = run.targetConflict?.owners.includes(task.id) ? run.targetConflict : undefined;
    if ((run.targetConflict && !conflict) || (run.correctionTasks && !run.correctionTasks.includes(task.id))) {
      const prior = work.jobs.find((entry) => entry.id === task.id && entry.attempt === run.attempt - 1);
      if (prior?.phase !== "complete" || !prior.resultCommit || !prior.branch || !prior.workspace) throw new Error(`Missing prior result to keep: ${task.id}`);
      job.workspace = prior.workspace; job.branch = prior.branch; job.startSha = prior.startSha;
      job.resultCommit = prior.resultCommit; job.resultTree = prior.resultTree;
      job.outOfScope = prior.outOfScope; job.committedUntracked = prior.committedUntracked;
      job.outcome = prior.outcome;
      job.phase = "complete"; job.finishedAt = prior.finishedAt ?? new Date().toISOString();
      completed.add(task.id); saveRun(directory, run);
      return;
    }
    try {
      let git: GitWorkspace;
      if (job.workspace && job.branch) {
        const prior = work.jobs.find((entry) => entry.id === task.id && entry.attempt === run.attempt - 1);
        git = { ...integration, path: job.workspace, branch: job.branch, startSha: job.startSha ?? prior?.resultCommit ?? integration.baseSha };
      } else if (run.attempt === 0) {
        try { git = recoverWorkspace(run.project, integration.id, integration, task.id); }
        catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith("workspace-missing:")) throw error;
          git = createTaskWorkspace(run.project, integration, task.id);
        }
      } else if (conflict) {
        const prior = [...work.jobs].reverse().find((entry) => entry.id === task.id && entry.attempt < run.attempt && entry.branch && entry.workspace);
        const committed = [...work.jobs].reverse().find((entry) => entry.id === task.id && entry.resultCommit);
        if (!prior?.branch || !prior.workspace || !committed?.resultCommit) throw new Error(`Missing prior correction result: ${task.id}`);
        git = { ...integration, branch: prior.branch, path: prior.workspace, startSha: committed.resultCommit };
      } else {
        const prior = work.jobs.find((entry) => entry.id === task.id && entry.attempt === run.attempt - 1);
        if (prior?.phase !== "complete" || !prior.branch || !prior.resultCommit) throw new Error(`Missing prior correction result: ${task.id}`);
        git = { ...integration, branch: prior.branch, path: prior.workspace, startSha: prior.resultCommit };
        if (mergeTaskCommits(git, []).sha !== prior.resultCommit) throw new Error(`Prior worker branch changed: ${task.id}`);
      }
      job.workspace = git.path; job.branch = git.branch;
      if (!job.startSha) {
        if (conflict && currentMergeHead(git.path) === conflict.target) {
          job.startSha = git.startSha;
          job.dependencies = job.dependencies ?? [];
        } else {
          job.dependencies = sources(ancestors(plan, task));
          saveRun(directory, run);
          const seed = mergeTaskCommits(git, job.dependencies, { recover: true });
          git.startSha = seed.sha; job.startSha = seed.sha;
        }
        saveRun(directory, run);
      }
      if (!existsSync(join(directory, "evidence", `setup-worker-${task.id}.json`)) ||
          JSON.parse(readFileSync(join(directory, "evidence", `setup-worker-${task.id}.json`), "utf8")).status !== "ready") {
        await setup(directory, run, brief, git.path, `worker-${task.id}`);
      }
      const scope = conflict?.scope?.length ? conflict.scope : task.outputs;
      // Light docs model only for a docs task outside conflict repair, until it once hands the task back.
      const role = task.kind === "docs" && run.models.docs && !conflict && !work.jobs.some((entry) => entry.id === task.id && entry.role === "worker") ? "docs" : "worker";
      const model = run.models[role]!;
      // Before removeUntracked, so untracked code counts too; the role is saved before the reset, so a kill in between never reruns docs.
      // A docs model's blockade goes the same way (ux-bledy-drobne-revised 2026-11-10: Haiku blocked on README lines it could add itself).
      const handBack = (blocked?: string) => {
        if (role !== "docs") return false;
        const outside = taskChanges(git).filter((path) => !docsPath(path));
        if (!outside.length && blocked === undefined) return false;
        warn(run)(`Zadanie ${task.id} na modelu docs ${blocked === undefined ? `zmieniło pliki spoza dokumentacji (${outside.join(", ")})` : `zgłosiło blokadę (${blocked})`}; kontroler cofnął zadanie i oddał je zwykłemu workerowi.`);
        job.role = "worker"; job.startedAt = undefined; job.pid = undefined; job.outcome = undefined;
        saveRun(directory, run);
        resetTask(git, join(directory, "evidence", `cleanup-${run.attempt}-${task.id}-docs.json`));
        return true;
      };
      if (conflict && run.candidateSha && run.candidateSha !== conflict.target && !commitContains(git.path, run.candidateSha, headCommit(git.path))) {
        const brought = mergeCommit(git, run.candidateSha, false);
        if (brought.status === "conflict") {
          markTargetTriage(run, "Could not bring completed worker results onto the repair branch without a new conflict.");
          saveRun(directory, run);
          return;
        }
      }
      if (conflict) {
        const opened = openTargetMerge(git, conflict.target);
        if (opened.status === "merged") {
          job.committedUntracked = cleanupUntracked(git, join(directory, "evidence", `cleanup-${run.attempt}-${task.id}.json`), scope, run);
          const result = captureCandidate(git, scope, task.instructions, conflict.target);
          job.resultCommit = result.sha; job.resultTree = result.tree;
          job.outOfScope = result.outOfScope;
          job.phase = "complete"; job.finishedAt = new Date().toISOString();
          completed.add(task.id); saveRun(directory, run);
          return;
        }
      }
      if (job.startedAt && !currentMergeHead(git.path) && committedTaskResult(git)) {
        if (handBack()) return await dispatch(task);
        job.committedUntracked = cleanupUntracked(git, join(directory, "evidence", `cleanup-${run.attempt}-${task.id}.json`), scope, run);
        const result = captureCandidate(git, scope, task.instructions, conflict?.target);
        job.resultCommit = result.sha; job.resultTree = result.tree;
        job.outOfScope = result.outOfScope;
        job.phase = "complete"; job.finishedAt = new Date().toISOString();
        completed.add(task.id); saveRun(directory, run);
        return;
      }
      const selectedLessons = selectLessons(git.path, brief);
      const tenX = tenXGuidance(brief, git.path, selectedLessons.text);
      if (selectedLessons.warning && !(run.warnings ?? []).includes(selectedLessons.warning)) {
        (run.warnings ??= []).push(selectedLessons.warning);
      }
      const nonTenXLessons = !tenX && selectedLessons.text
        ? `\n\n## Lekcje projektu (context/foundation/lessons.md)\n\n${selectedLessons.text}`
        : "";
      const direction = projectDirectionBlock(git.path);
      const parallel = parallelAwarenessBlock({
        root: dirname(directory),
        selfId: run.id,
        project: run.project,
        ownOutputs: scope,
        plan,
        currentTaskId: task.id,
        sourceStatus: run.gitBase?.sourceStatus,
      });
      job.phase = "running"; job.startedAt = new Date().toISOString(); job.role = role; saveRun(directory, run);
      // UI job: screenshots go to job evidence, never into the player's repo (F-02 app-shell-and-design-tokens, 2026-10-21).
      const screens = brief.tools?.includes("browser") ? join(directory, "evidence", `screens-${run.attempt}-${task.id}`) : undefined;
      if (screens) mkdirSync(screens, { recursive: true });
      // omp workers on this writable turn end with the report buttons (omp-report-tools.ts); the JSON answer stays only as the fallback.
      const buttons = usesReportTools(model, true, role);
      const invokeWorker = (reportError?: string) => invokeAgent({
        directory, label: `worker-${run.attempt}-${task.id}${reportError ? "-report" : ""}`, model: reportError ? { ...model, prewalkInto: undefined } : model, role, cwd: git.path, writable: !reportError,
        timeoutMs: model.timeoutMs ?? brief.timeouts?.agentMs, schema: workerOutcomeSchema, signal: cancellation.signal,
        additionalTools: brief.tools, skills: brief.skills, mcp: brief.mcp, workerProject: run.project,
        // T486: the brief checks for the check guard (omp-check-guard.ts), loaded only on the writable omp turn with the report buttons.
        env: {
          ...workerEnv(git.path),
          [checkGuardEnv]: JSON.stringify(brief.checks.map(({ name, argv }) => ({ name, argv }))),
          [mapReminderEnv]: JSON.stringify({ outputs: scope, capabilities: capabilityPatterns(git.path) }),
        },
        instructions: reportError ? `Oddaj wyłącznie raport JSON według schematu. Nie zmieniaj plików i nie uruchamiaj testów. Poprzedni raport: ${reportError}\nZadanie: ${JSON.stringify(task)}\nPrzeczytaj lokalne commity i dowody, jeśli potrzebujesz odtworzyć wynik.${checksGuidance(brief, red, run.checkLimits)}\n${JSON.stringify(workerOutcomeSchema)}` : (readFileSync(join(roles, "worker.md"), "utf8") + tenX + nonTenXLessons + direction +
          `\n\nApproved outcome (authoritative):\n${JSON.stringify(brief)}\n\nYour assignment:\n${JSON.stringify(conflict ? { ...task, outputs: scope } : task)}\n` +
          (job.pid ? "Recovery: inspect existing local commits and uncommitted work first; preserve useful WIP and finish this same assignment.\n" : "") +
          `Full project is available in the current worktree (.). Inputs are reading hints, not a file boundary. Primary source changes (add/modify/delete; both rename paths): ${scope.join(", ")}. Both task.outputs and brief.outputs are primary assignments, not hard walls. Make necessary supporting changes elsewhere in the repo instead of blocking, including code/tests for an otherwise documentation-only task. A task instruction forbidding code/test edits solely because of the task split does not override the approved goal. In your report list every path changed outside your assignment or the brief's primary outputs, each with one sentence explaining why the goal requires it.\n` +
          (conflict ? "All completed workers' results are merged onto this repair branch. Preserve them while resolving the target conflict.\n" : `Committed ancestors are already merged: ${JSON.stringify(job.dependencies)}. Independent workers' changes are not available. Preserve dependency sources.\n`) +
          (parallel ? `${parallel.replace(/^\n+/, "\n")}\n\n` : "") +
          `Keep branch ${git.branch}; local commits are allowed with subject \"${task.id}: <what this commit changes>\" in the brief's language, about your task, not the job goal (at most 72 characters), and body \"${run.id}\". Never push, deploy, merge into the original, reset, stash or use --force. Never stage or report .env* values. Do not alter approved acceptance criteria/check commands or controller evidence; repository tests and fixtures may be updated when required by the goal, never weakened to hide failures. Do not manually edit .git or coordination records, write outside the repo or use escaping symlinks; commit new files the goal needs; only build, cache, coverage and log artifacts stay out of commits.\n` +
          `${evidenceHint}\n` +
          "Shell and local tests are available without interactive approvals.\n" +
          `Wypełnij realRun i selfCheck według opisów ${buttons ? "parametrów guzika" : "schematu"}; deklarację uruchomienia poprzyj śladem w report lub dowodach.\n` +
          (screens ? `Job z UI: zrzuty PNG zapisuj tylko w ${screens}, nigdy w repo. To jedyny wyjątek od zakazu zapisu poza repo, w .git i w dowodach kontrolera. W selfCheck podaj adres z portem, na którym oglądałeś tę aplikację (sprawdź, że to ona), skąd wziąć login demo (ścieżka albo wartość, jeśli nie jest sekretem) i obejrzane ekrany.\n` : "") +
          correction) + approvedDecisions(directory) + checksGuidance(brief, red, run.checkLimits) +
          (buttons ? `\n${reportButtonsGuidance}` : `\nReturn ONLY JSON matching:\n${JSON.stringify(workerOutcomeSchema)}`),
        onStart: (pid) => { job.pid = pid; run.modelStarted = true; saveRun(directory, run); },
        onUsage: (usage) => { run.metrics?.usage.push({ role, attempt: run.attempt, ...usage }); }, onWarning: warn(run, directory),
      });
      let missingReport: string | undefined;
      const raw = await invokeWorker().catch(error => {
        if (!(error instanceof Error) || !error.message.includes(" returned no report;")) throw error;
        missingReport = error.message;
        return "";
      }).finally(() => noteFullChecks(directory, run, brief, task.id));
      // The result of the call that just returned, bound to its label (or its rate-limit fallback): a button wins over any text the model added.
      let outcome: WorkerOutcome | undefined;
      if (buttons) {
        try {
          const pressed = validateWorkerOutcome(readReportOutcome(directory, `worker-${run.attempt}-${task.id}`));
          // A blocker pressed after this call's oddaj_gotowe was rejected as invalid JSON is not a worker block; the missing-report path decides.
          outcome = pressed.status === "blocked" && rejectedReadyCall(directory, `worker-${run.attempt}-${task.id}`) ? undefined : pressed;
        } catch { /* no usable press: JSON answer, then one report turn */ }
      }
      if (!outcome) {
        try {
          outcome = validateWorkerOutcome(agentJSON(raw, model));
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          const turn = await invokeWorker((missingReport ?? error.message) + parseErrorHint(directory, `worker-${run.attempt}-${task.id}`)).catch((turnError) => {
            if (turnError instanceof Error && turnError.message.includes(" returned no report;")) return turnError;
            throw turnError;
          });
          try {
            if (turn instanceof Error) throw turn;
            outcome = validateWorkerOutcome(agentJSON(turn, model));
          } catch (turnError) {
            if (!(turnError instanceof Error)) throw turnError;
            outcome = fallbackOutcome(run, `worker-${run.attempt}-${task.id}`, turnError.message, workerLeftChanges(git, scope));
          }
        }
      }
      job.outcome = outcome;
      if (outcome.status === "blocked") {
        if (handBack(String(outcome.reason))) return await dispatch(task);
        throw new Error(`Worker blocked: ${outcome.reason}`);
      }
      const unresolved = unmergedPaths(git.path);
      if (unresolved.length) {
        job.phase = "blocked"; job.problem = `unresolved-merge: ${unresolved.join(", ")}`; job.finishedAt = new Date().toISOString();
        saveRun(directory, run);
        return;
      }
      if (handBack()) return await dispatch(task);
      job.committedUntracked = cleanupUntracked(git, join(directory, "evidence", `cleanup-${run.attempt}-${task.id}.json`), scope, run);
      const result = captureCandidate(git, scope, task.instructions, conflict?.target);
      job.resultCommit = result.sha; job.resultTree = result.tree;
      job.outOfScope = result.outOfScope;
      job.phase = "complete"; job.finishedAt = new Date().toISOString();
      completed.add(task.id); saveRun(directory, run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("Unmerged paths remain:")) {
        job.phase = "blocked"; job.problem = `unresolved-merge: ${message.slice("Unmerged paths remain: ".length)}`; job.finishedAt = new Date().toISOString();
        saveRun(directory, run);
        return;
      }
      if (message.startsWith("target-conflict:")) {
        markTargetTriage(run, message);
        job.phase = "blocked"; job.problem = message; job.finishedAt = new Date().toISOString();
        saveRun(directory, run);
        return;
      }
      recordFailure(directory, error, `worker:${task.id}`);
      job.phase = "blocked"; job.problem = message; job.finishedAt = new Date().toISOString();
      saveRun(directory, run);
      siblingTimer ??= setTimeout(() => cancellation.abort("timeout waiting for independent workers after a blocked assignment"), timeoutMs(brief.timeouts?.siblingMs, defaultTimeouts.siblingMs));
    }
  }
  try {
    for (;;) {
      for (const task of readyTasks(plan, completed, started).slice(0, 2 - running.size)) {
        started.add(task.id);
        const promise = dispatch(task).finally(() => { running.delete(task.id); });
        running.set(task.id, promise);
      }
      if (!running.size) break;
      await Promise.race(running.values());
    }
  } finally {
    await Promise.all(running.values());
    clearTimeout(siblingTimer);
  }
  // Async dispatch mutates this shared object; the pre-dispatch phase narrowing is stale.
  if ((run as Run).phase === "triage") return;
  const unresolved = jobs.filter((job) => job.problem?.startsWith("unresolved-merge:"));
  if (unresolved.length) {
    if (run.attempt < 2 && run.targetConflict) {
      run.correction = repairText(run.targetConflict.target, run.targetConflict.paths, run.candidateSha, run.targetConflict.scope ?? brief.outputs);
      run.attempt++;
      run.phase = "worker";
      run.integrationStart = undefined;
      run.verdict = undefined;
      saveRun(directory, run);
      return;
    }
    markTargetTriage(run, "Target conflict remained unresolved after two correction rounds. Do not repeat automatically.");
    saveRun(directory, run);
    return;
  }
  if (completed.size !== plan.tasks.length) {
    for (const job of jobs.filter((job) => job.phase === "waiting")) {
      const task = plan.tasks.find((task) => task.id === job.id)!;
      job.phase = "blocked"; job.problem = `Blocked dependencies: ${ancestors(plan, task).filter((parent) => !completed.has(parent.id)).map((parent) => parent.id).join(", ")}`;
    }
    saveRun(directory, run);
    if (jobs.some((job) => job.problem?.includes("Worker blocked:"))) {
      run.adoptedSha = preserveUseful(run, true);
      run.requiresDecision = true; run.reason = "worker-blocked";
      saveRun(directory, run);
    }
    throw new Error(jobs.filter((job) => job.phase === "blocked").map((job) => `${job.id}: ${job.problem}`).join("\n"));
  }
  run.phase = "integration"; saveRun(directory, run);
  const ordered = ancestors(plan, { id: "integration", instructions: "", outputs: [], dependsOn: plan.tasks.map((task) => task.id) });
  const commits = sources(ordered);
  let candidate;
  try { candidate = mergeTaskCommits({ ...integration, startSha: integrationStart }, commits, { recover: true }); }
  catch (error) {
    // Task-vs-task conflict takes the target-conflict repair path: the incoming task merges the integration HEAD on its own branch (F-02 app-shell-and-design-tokens: package.json).
    const found = /^merge-conflict: (.*?); destination integration \(.*?\); incoming (\S+); merged .*?(; abort failed)?$/.exec(error instanceof Error ? error.message : "");
    if (!found || found[3]) throw error;
    const head = mergeTaskCommits(integration, []), target = head.sha, paths = found[1]!.split(", ").filter(Boolean), owner = found[2]!;
    const scope = plan.tasks.find((task) => task.id === owner)!.outputs;
    run.targetConflict = { target, paths, owners: [owner], command: `git merge --no-edit ${target}`, scope };
    run.candidateSha = target; run.candidateTree = head.tree; run.correctionTasks = undefined;
    if (run.attempt >= 2) markTargetTriage(run, "Task conflict remained unresolved within the two correction rounds. Do not repeat automatically.");
    else {
      run.correction = repairText(target, paths, run.candidateSha, scope);
      run.attempt++; run.phase = "worker"; run.integrationStart = undefined; run.verdict = undefined;
    }
    saveRun(directory, run);
    return;
  }
  run.candidateSha = candidate.sha; run.candidateTree = candidate.tree; run.candidatePath = integration.path;
  run.outOfScope = candidateScope(run, brief, integration.baseSha, candidate.sha, run.targetConflict?.target);
  writeFileSync(join(directory, "evidence", `integration-${run.attempt}.json`), JSON.stringify({ planDigest: work.planDigest, sources: commits, ...candidate, outOfScope: run.outOfScope }, null, 2));
  saveRun(directory, run);
}

type CheckResult = { name: string; argv: string[]; exit: number; stdout: string; stderr: string; durationMs?: number; problem?: string; reusedFrom?: string };

function checkLogExcerpt(directory: string, path: string) {
  const fullPath = resolve(directory, path);
  const fd = openSync(fullPath, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 10 * 1024));
    const count = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    let start = 0;
    // A byte-limited UTF-8 tail must not start in the middle of a code point.
    while (start < count && (buffer[start]! & 0xc0) === 0x80) start++;
    const content = buffer.subarray(start, count).toString("utf8");
    const lines = content.split("\n");
    const newline = content.endsWith("\n");
    if (newline) lines.pop();
    return { path: fullPath, tail: lines.slice(-100).join("\n") + (newline ? "\n" : ""), truncated: size > count || start > 0 || lines.length > 100 };
  } finally { closeSync(fd); }
}
const outputTail = (directory: string, check: CheckResult) =>
  [check.stdout, check.stderr].filter(existsSync).map((path) => checkLogExcerpt(directory, path).tail.trim()).filter(Boolean).join("\n").split("\n").slice(-20).join("\n") || "(pusto)";
// UI job: the controller serves the candidate on a fresh port and screenshots it; no model executes code and worker screenshots are not evidence
// (F-02 app-shell-and-design-tokens: port 4321 served another app; F-03 client-app phase 5: a worker screenshotted a hand-injected panel).
async function previewScreens(directory: string, preview: NonNullable<Brief["preview"]>, attempt: number | string, cwd: string): Promise<CheckResult | undefined> {
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = String(free.port);
  await free.stop(true);
  const base = `http://localhost:${port}`;
  const argv = preview.argv.map((arg) => arg.replaceAll("{port}", port));
  const log = (name: string) => [join(directory, `evidence/${name}.stdout`), join(directory, `evidence/${name}.stderr`)] as const;
  const [stdout, stderr] = log(`preview-${attempt}`);
  const screens = join(directory, "evidence", `screens-arbiter-${attempt}`);
  mkdirSync(screens, { recursive: true });
  const storage = join(directory, `preview-${attempt}.storage.json`);
  const extra = join(directory, `preview-${attempt}.paths`);
  let paths = preview.paths ?? ["/"];
  // ui-chat client-app 2026-10-25: smoke wrote to the shared local database, so the screenshots showed its leftovers instead of the seed.
  if (preview.reset) {
    const [out, err] = log(`preview-reset-${attempt}`);
    const reset = await runProcess({ argv: preview.reset.argv, cwd, env: workerEnv(), stdout: out, stderr: err, timeoutMs: timeoutMs(preview.reset.timeoutMs, 120000) });
    if (reset.exit !== 0) return { name: "preview", argv: preview.reset.argv, exit: reset.exit || 128, stdout: out, stderr: err, problem: `reset podglądu przed startem serwera nie przeszedł (exit ${reset.exit})` };
  }
  const control = new AbortController();
  let exit: number | undefined;
  const running = runProcess({ argv, cwd, env: { ...workerEnv(), PORT: port }, stdout, stderr, signal: control.signal, timeoutMs: defaultTimeouts.checkMs })
    .then((result) => { exit = result.exit; }, () => { exit ??= 128; });
  try {
    const deadline = performance.now() + timeoutMs(preview.timeoutMs, 120000);
    let answered = false;
    while (!answered && exit === undefined && performance.now() < deadline) {
      try { await fetch(base, { signal: AbortSignal.timeout(2000) }); answered = true; }
      catch { await Bun.sleep(250); }
    }
    // T97 client-app: Astro 7 went to the background (parent exit 0) and still answered, so the trial passed but deliver refused; an exit before the end of the screenshots is always a refusal.
    const gone = () => `serwer podglądu poszedł w tło albo się skończył (exit ${exit}) — przepis musi trzymać serwer na pierwszym planie (np. Astro 7: ASTRO_DEV_BACKGROUND=1)`;
    if (!answered) return { name: "preview", argv, exit: exit || 128, stdout, stderr, problem: exit === undefined ? `podgląd nie odpowiedział pod ${base}` : `${gone()}, zanim odpowiedział pod ${base}` };
    // Views behind a login need the project's demo session (client-app src/middleware.ts:49-52 redirects to /auth/signin).
    // The session file stays in job state outside evidence and prompts, and is deleted after the screenshots.
    if (preview.auth) {
      const [out, err] = log(`preview-auth-${attempt}`);
      const login = await runProcess({ argv: preview.auth.argv, cwd, env: { ...workerEnv(), PORT: port, CAISSA_STORAGE_STATE: storage, CAISSA_PREVIEW_PATHS: extra }, stdout: out, stderr: err, timeoutMs: timeoutMs(preview.auth.timeoutMs, 120000) });
      if (login.exit !== 0 || !existsSync(storage)) return { name: "preview", argv: preview.auth.argv, exit: login.exit || 128, stdout: out, stderr: err, problem: "logowanie podglądu nie zapisało CAISSA_STORAGE_STATE" };
      // Views with ids known only at preview time (S-03: /settings/staffing/<departmentId>): the login script may list them, one path per line.
      const added = existsSync(extra) ? readFileSync(extra, "utf8").split("\n").map((line) => line.trim()).filter(Boolean) : [];
      const bad = added.find((path) => !path.startsWith("/"));
      if (bad) return { name: "preview", argv: preview.auth.argv, exit: 1, stdout: out, stderr: err, problem: `logowanie podglądu zapisało w CAISSA_PREVIEW_PATHS złą ścieżkę ${JSON.stringify(bad)}: każda linia to ścieżka od /, bez hosta` };
      paths = [...paths, ...added];
    }
    // S-42 client-app: `--color-scheme` emulates only prefers-color-scheme, and an app with its theme in localStorage ignores it.
    // preview.theme writes that entry per scheme into a storage state merged with the login session; same place and lifetime as the session file.
    const schemes = preview.schemes ?? ["light", "dark"];
    const state = (scheme: "light" | "dark") => {
      if (!preview.theme) return preview.auth ? storage : undefined;
      const session = preview.auth ? JSON.parse(readFileSync(storage, "utf8")) as { cookies?: unknown[]; origins?: { origin: string; localStorage?: { name: string; value: string }[] }[] } : {};
      const value = preview.theme.values?.[scheme] ?? scheme, key = preview.theme.storageKey, origins = session.origins ?? [];
      const own = origins.find((entry) => entry.origin === base) ?? { origin: base, localStorage: [] };
      own.localStorage = [...(own.localStorage ?? []).filter((item) => item.name !== key), { name: key, value }];
      const file = join(directory, `preview-${attempt}.storage-${scheme}.json`);
      writeFileSync(file, JSON.stringify({ ...session, cookies: session.cookies ?? [], origins: [...origins.filter((entry) => entry !== own), own] }));
      return file;
    };
    const twins: string[] = [];
    for (const path of paths) for (const [size, viewport] of [["390", "390,844"], ["desktop", "1440,900"]] as const) {
      // A path with a long query (S-57 client-app: `?notice=<encoded sentence>`) made a file name over 255 bytes (ENAMETOOLONG).
      const slug = path.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "root";
      const stem = `${slug.length > 100 ? `${slug.slice(0, 90)}-${Bun.hash(path).toString(36)}` : slug}-${size}`;
      for (const scheme of schemes) {
        const name = `${stem}-${scheme}`, loaded = state(scheme);
        const shot = ["playwright", "screenshot", "--viewport-size", viewport, "--color-scheme", scheme, "--full-page", ...(preview.waitMs ? ["--wait-for-timeout", String(preview.waitMs)] : []), ...(loaded ? ["--load-storage", loaded] : []), base + path, join(screens, `${name}.png`)];
        const [out, err] = log(`screen-${attempt}-${name}`);
        const result = await runProcess({ argv: shot, cwd, env: workerEnv(), stdout: out, stderr: err, timeoutMs: 120000 });
        if (result.exit !== 0) return { name: "preview", argv: shot, exit: result.exit, stdout: out, stderr: err, problem: `zrzut nie wyszedł: ${base + path} (brak Chromium? playwright install chromium-headless-shell)` };
      }
      if (schemes.length === 2 && readFileSync(join(screens, `${stem}-light.png`)).equals(readFileSync(join(screens, `${stem}-dark.png`)))) twins.push(stem);
    }
    if (twins.length) return { name: "preview", argv, exit: 1, stdout, stderr, problem: `zrzuty light i dark są identyczne (${twins.join(", ")}), aplikacja nie reaguje na --color-scheme; ${preview.theme ? `klucz localStorage ${JSON.stringify(preview.theme.storageKey)} z preview.theme też nie przełącza motywu, popraw storageKey albo values` : "dodaj preview.theme.storageKey (klucz localStorage motywu)"}, a aplikacja tylko ciemna daje schemes ["dark"]` };
    if (exit !== undefined) return { name: "preview", argv, exit: exit || 128, stdout, stderr, problem: gone() };
  } finally { control.abort(); await running; for (const file of [storage, extra, ...(["light", "dark"] as const).map((scheme) => join(directory, `preview-${attempt}.storage-${scheme}.json`))]) rmSync(file, { force: true }); }
}
// The controller's preview on a clean checkout of the target HEAD, without a model: `caissa preview` and the UI preflight (zlecenie 43).
async function previewTrial(project: string, preview: NonNullable<Brief["preview"]>, setup?: Brief["setup"], sha = headCommit(project)) {
  if (!Bun.which("playwright")) throw new Error("Brak Playwrighta w PATH, a kontroler robi nim zrzuty podglądu. Zainstaluj: npm install -g playwright && playwright install chromium-headless-shell");
  const directory = temporaryDirectory("caissa-preview-");
  const checkout = createCheckout(project, sha);
  try {
    try { await setupWorkspace(project, checkout, { setup }, join(directory, "evidence"), "preview"); }
    catch (error) { return { directory, screens: [], failure: `setup checkoutu padł: ${error instanceof Error ? error.message : String(error)}` }; }
    const red = await previewScreens(directory, preview, "trial", checkout);
    return { directory, screens: screenshots(directory, "trial"), failure: red && `${red.problem}. Ogon wyjścia:\n${outputTail(directory, red)}` };
  } finally { removeCheckout(checkout); }
}
function checkEnv(temporary: string) {
  mkdirSync(join(temporary, "home"));
  mkdirSync(join(temporary, "tmp"));
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("HERDR_"))), PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(temporary, "home"), TMPDIR: join(temporary, "tmp"), LANG: process.env.LANG ?? "C.UTF-8", CAISSA_SLOT: process.env.CAISSA_SLOT ?? "0" };
}
// A check red on the target HEAD is a certain controller FAIL that no worker may fix (S-03 staffing-minimums-and-request-window: lint red from
// f6c6548 in a forbidden file, found by a worker ~15 min and ~$2 in). Skipped: checks the job brings to life (`new`) or that name an output path.
// First red check on a clean checkout of sha; a check the job itself makes green (new, or naming an output) is skipped.
export type BaselineRed = { name: string; exit: number; tail: string; timeoutMs?: number };
// Durations of green checks are keyed by the index in brief.checks (names need not be unique).
export async function baselineChecks(project: string, brief: Brief, sha: string, candidates: Brief["checks"], limitOf: (check: Brief["checks"][number]) => number = (check) => briefCheckLimit(brief, check)): Promise<{ red?: BaselineRed; durations: { index: number; ms: number }[] }> {
  const checks = candidates.filter((check) => !check.new && !check.argv.some((arg) => brief.outputs.some((output) => arg.includes(output))));
  const durations: { index: number; ms: number }[] = [];
  if (!checks.length) return { durations };
  const directory = temporaryDirectory("caissa-baseline-");
  const checkout = createCheckout(project, sha);
  try {
    const env = checkEnv(directory);
    // A failing setup blocks the job itself before models, with its own evidence.
    try { await setupWorkspace(project, checkout, brief, join(directory, "evidence"), "baseline"); } catch { return { durations }; }
    for (const [index, check] of checks.entries()) {
      const [stdout, stderr] = [join(directory, `evidence/baseline-${index}.stdout`), join(directory, `evidence/baseline-${index}.stderr`)];
      const limit = limitOf(check), started = performance.now();
      let timedOut = false;
      const exit = await runProcess({ argv: check.argv, cwd: checkout, env, stdout, stderr, timeoutMs: limit }).then((result) => result.exit, (error) => { timedOut = /^timeout after \d+ms/.test(error instanceof Error ? error.message : String(error)); return 128; });
      if (exit === 0) { durations.push({ index: brief.checks.indexOf(check), ms: performance.now() - started }); continue; }
      const tail = [stdout, stderr].filter(existsSync).map((path) => checkLogExcerpt(directory, path).tail.trim()).filter(Boolean).join("\n").split("\n").slice(-20).join("\n");
      return { red: { name: check.name, exit, tail, ...(timedOut ? { timeoutMs: limit } : {}) }, durations };
    }
    return { durations };
  } finally { removeCheckout(checkout); removeTemporary(directory); }
}
// Q18: a controller killed during checks (stop's SIGKILL after 150 ms, OOM, kill -9) leaves run.checkTemporary behind. The next controller,
// landing, stop or close removes it once no group of the job lives: only an exact <tmpdir>/caissa-check-XXXXXX directory, never a path a broken
// run.json or another TMPDIR points elsewhere. Check journals live in the job's evidence, so assertProcessesStopped covers the checks using it.
export function dropCheckTemporary(run: Run, directory: string) {
  const path = run.checkTemporary;
  if (!path) return;
  try { assertProcessesStopped(directory, run.work?.jobs); }
  catch (error) {
    (run.warnings ??= []).push(`Nie usunięto katalogu checków ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const temporary = realpathSync(tmpdir());
  if (existsSync(path)) {
    if (dirname(path) === temporary && /^caissa-check-[A-Za-z0-9]{6}$/.test(basename(path)) && lstatSync(path).isDirectory()) rmSync(path, { recursive: true, force: true });
    else (run.warnings ??= []).push(`Nie usunięto katalogu checków ${path}: to nie jest katalog caissa-check-XXXXXX w ${temporary}.`);
  }
  delete run.checkTemporary;
}
async function executeChecks(directory: string, brief: Brief, attempt: number | string, run: Run): Promise<CheckResult[]> {
  if (!run.git || !run.candidateSha) throw new Error("Checks require a committed Git candidate.");
  const checks: CheckResult[] = [];
  // Only a controller after resume reaches here with a predecessor's path, and resume has already passed assertProcessesStopped.
  dropCheckTemporary(run, directory);
  const temporary = temporaryDirectory("caissa-check-");
  run.checkTemporary = temporary;
  saveRun(directory, run);
  const env = checkEnv(temporary);
  let checkout: string | undefined;
  try {
    const workspace = checkout = createCheckout(run.project, run.candidateSha, run.id);
    (run.checkouts ??= []).push(checkout);
    saveRun(directory, run);
    assertCleanCheckout(workspace, run.candidateSha);
    await setup(directory, run, brief, workspace, `checks-${attempt}`);
    // Preview fix: same candidate and tree as the evaluation it repairs, so its green checks stand; only the screenshots are new.
    if (previewRetake(run)) checks.push(...reusedChecks(directory, run, brief));
    // W3: a resume with the same candidate keeps green checks of this label; a timeout truncates the file, so match name and argv.
    const resumed = previewRetake(run) ? [] : reusableChecks(directory, run, brief, String(attempt));
    if (resumed.length) {
      (run.warnings ??= []).push(`Wznowienie przejęło zielone checki oceny ${attempt}: ${resumed.map((check) => check.name).join(", ")}.`);
      saveRun(directory, run);
    }
    for (const [index, check] of (previewRetake(run) ? [] : brief.checks).entries()) {
      const saved = resumed.findIndex((row) => sameCheck(row, check));
      if (saved >= 0) {
        const [row] = resumed.splice(saved, 1);
        if (row) checks.push(row);
        continue;
      }
      const stdout = join(directory, `evidence/check-${attempt}-${index}.stdout`);
      const stderr = join(directory, `evidence/check-${attempt}-${index}.stderr`);
      const started = performance.now();
      try {
        const result = await runProcess({ argv: check.argv, cwd: workspace, env, stdout, stderr, timeoutMs: checkLimit(run, brief, index) });
        checks.push({ ...check, exit: result.exit, stdout, stderr, durationMs: performance.now() - started });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        checks.push({ ...check, exit: 128, stdout, stderr, durationMs: performance.now() - started, problem: message });
        throw error;
      } finally {
        writeFileSync(join(directory, "evidence", `checks-${attempt}.json`), JSON.stringify(checks, null, 2));
        recordCheckSource(directory, String(attempt), run);
      }
    }
    // A preview that does not start or cannot be screenshotted is a red check.
    if (brief.preview && checks.every((check) => check.exit === 0)) {
      const started = performance.now();
      const red = await previewScreens(directory, brief.preview, attempt, workspace);
      if (red) checks.push({ ...red, durationMs: performance.now() - started });
    }
    writeFileSync(join(directory, "evidence", `checks-${attempt}.json`), JSON.stringify(checks, null, 2));
    recordCheckSource(directory, String(attempt), run);
    return checks;
  } finally {
    removeTemporary(temporary);
    delete run.checkTemporary; // the next saveRun records it
  }
}

// S-03 staffing-minimums-and-request-window-2: the worker measured the field width in a browser but kept it out of every check, reading
// "no changes to checks" as a ban; round 2 added a smoke step (2b163a5) and passed, one round (~10 min, ~$1.1) late.
// Round 0 too: S-07 (client-app, 2026-10-23) “pola ≥44 px, widoczny focus” had no assertion in any check and cost a correction round.
const evidenceHint = "A criterion without executed evidence needs a test or step in a project script that an existing brief check already runs (unit tests, smoke): adding it is allowed and required. Never change the brief's checks, their argv or the criteria.";
function evaluationLabel(run: Run): string {
  return `${run.attempt}${run.previewFix?.attempt === run.attempt ? "-preview-1" : ""}${run.evaluationRevision ? `-catchup-${run.evaluationRevision}` : ""}`;
}

// Preview fix (holidays-manual, client-app, 2026-10-25): 6/7 PASS on green checks, the one FAIL only lacked ?m=2026-11 in the preview paths.
// The same job, SHA and approved packet get one re-evaluation with a corrected preview: reused checks, new screenshots, the full arbiter.
function previewRetake(run: Run): boolean {
  return !!run.previewFix && !run.previewFix.evaluated && run.previewFix.attempt === run.attempt && !run.evaluationRevision;
}
function evidenceJSON(directory: string, name: string): unknown {
  const path = join(directory, "evidence", name);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
// Checks are reused only from an evaluation of this exact candidate and tree, and only when every brief check was green.
function greenChecks(directory: string, run: Run, brief: Brief, from: string): CheckResult[] | string {
  const source = evidenceJSON(directory, `review-source-${from}.json`) as { candidate?: string; tree?: string } | undefined;
  if (!run.candidateSha || source?.candidate !== run.candidateSha || source.tree !== run.candidateTree) return `ocena ${from} dotyczy innego kandydata albo tree`;
  const checks = evidenceJSON(directory, `checks-${from}.json`) as CheckResult[] | undefined;
  if (!Array.isArray(checks) || checks.length !== brief.checks.length || brief.checks.some((check, index) => checks[index]?.name !== check.name || checks[index]?.exit !== 0)) return `checki oceny ${from} nie są w komplecie zielone`;
  return checks;
}
function reusedChecks(directory: string, run: Run, brief: Brief): CheckResult[] {
  const from = run.previewFix!.from, checks = greenChecks(directory, run, brief, from);
  if (typeof checks === "string") throw new Error(`Poprawka podglądu nie może przejąć checków: ${checks}.`);
  return checks.map((check) => ({ ...check, reusedFrom: from }));
}
function sameCheck(saved: { name?: string; argv?: string[] }, check: { name: string; argv: string[] }): boolean {
  return saved.name === check.name && Array.isArray(saved.argv) && saved.argv.length === check.argv.length && saved.argv.every((arg, index) => arg === check.argv[index]);
}
// Partial resume reuse. greenChecks refuses unless every check is green and review-source already exists; that file used to be written only before the arbiter.
function reusableChecks(directory: string, run: Run, brief: Brief, label: string): CheckResult[] {
  if (!run.candidateSha || !run.candidateTree) return [];
  const source = evidenceJSON(directory, `review-source-${label}.json`) as { candidate?: string; tree?: string } | undefined;
  if (source?.candidate !== run.candidateSha || source.tree !== run.candidateTree) return [];
  const saved = evidenceJSON(directory, `checks-${label}.json`);
  if (!Array.isArray(saved)) return [];
  const pool = (saved as CheckResult[]).filter((row) => row?.exit === 0 && typeof row.name === "string" && Array.isArray(row.argv));
  const taken: CheckResult[] = [];
  for (const check of brief.checks) {
    const index = pool.findIndex((row) => sameCheck(row, check));
    if (index < 0) continue;
    const [row] = pool.splice(index, 1);
    if (row) taken.push(row);
  }
  return taken;
}
function recordCheckSource(directory: string, label: string, run: Run) {
  if (!run.candidateSha || !run.candidateTree) return;
  writeFileSync(join(directory, "evidence", `review-source-${label}.json`), JSON.stringify({ candidate: run.candidateSha, tree: run.candidateTree }));
}
function savedVerdict(directory: string, brief: Brief, digest: string, label: string): { checks: CheckResult[]; review: Review } | undefined {
  try {
    const review = validateReview(evidenceJSON(directory, `arbiter-${label}.json`), brief, digest);
    const checks = evidenceJSON(directory, `checks-${label}.json`);
    if (!Array.isArray(checks)) return;
    return { checks: checks as CheckResult[], review };
  } catch { return; }
}
// Why the last evaluation is not a defect of the preview alone; otherwise the evaluation to repair and its failed screen criteria.
function previewFixBlocker(directory: string, run: Run): { why: string } | { from: string; defects: string[] } {
  if (successorId(directory, run)) return { why: "job został zastąpiony nowszym" };
  if (run.previewFix?.evaluated) return { why: "poprawka podglądu była już oceniona w tym jobie" };
  if (run.reason !== "brief-defect" && !(run.reason === "preview-failed" && run.previewFix)) return { why: `powód zatrzymania to ${run.reason ?? run.phase}, nie brief-defect` };
  if (!run.candidateSha || !run.candidateTree) return { why: "brak kandydata" };
  try {
    const brief = assertPacket(directory, run);
    if (!brief.preview) return { why: "brief nie ma przepisu podglądu" };
    const from = run.previewFix?.from ?? evaluationLabel(run);
    const failed = validateReview(evidenceJSON(directory, `arbiter-${from}.json`), brief, run.candidateSha).criteria.filter((criterion) => !criterion.passed);
    const other = failed.filter((criterion) => !criterion.briefDefect || !brief.acceptance.find((row) => row.id === criterion.id)?.screens);
    if (!failed.length) return { why: `ocena ${from} nie ma oblanych kryteriów` };
    if (other.length) return { why: `oblane kryteria poza samym podglądem: ${other.map((criterion) => criterion.id).join(", ")}` };
    const checks = greenChecks(directory, run, brief, from);
    if (typeof checks === "string") return { why: checks };
    return { from, defects: failed.map((criterion) => `${criterion.id}: ${criterion.briefDefect}`) };
  } catch (error) { return { why: error instanceof Error ? error.message : String(error) }; }
}
const canonical = (value: unknown) => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
// Only the camera moves without a new approval: query/hash and added paths, added schemes, timeoutMs, waitMs, theme. No screenshot or scheme goes away, and
// argv, auth, reset and source stay identical (Grok, rada 2026-10-25: a new reset argv is a new effect on the shared database, so it needs the player).
export function previewOnlyDelta(old: NonNullable<Brief["preview"]>, next: NonNullable<Brief["preview"]>): string {
  const camera = ["paths", "schemes", "timeoutMs", "waitMs", "theme"];
  const changed = [...new Set([...Object.keys(old), ...Object.keys(next)])].filter((key) => !camera.includes(key) && canonical((old as Record<string, unknown>)[key]) !== canonical((next as Record<string, unknown>)[key]));
  if (changed.length) throw new Error(`zmienia ${changed.join(", ")}`);
  const [oldPaths, newPaths] = [old.paths ?? ["/"], next.paths ?? ["/"]], pathname = (path: string) => path.split(/[?#]/)[0];
  // No screenshot goes away: each pathname keeps at least as many paths as before.
  const count = (paths: string[], path: string) => paths.filter((other) => pathname(other) === pathname(path)).length;
  const lost = [...new Set(oldPaths)].filter((path) => count(newPaths, path) < count(oldPaths, path));
  if (lost.length) throw new Error(`usuwa ścieżki ${lost.join(", ")}`);
  const [oldSchemes, newSchemes] = [old.schemes ?? ["light", "dark"], next.schemes ?? ["light", "dark"]];
  const dropped = oldSchemes.filter((scheme) => !newSchemes.includes(scheme));
  if (dropped.length) throw new Error(`usuwa motywy ${dropped.join(", ")}`);
  const delta = [
    ...(canonical(oldPaths) !== canonical(newPaths) ? [`paths ${oldPaths.join(", ")} → ${newPaths.join(", ")}`] : []),
    ...(canonical(oldSchemes) !== canonical(newSchemes) ? [`schemes ${oldSchemes.join(", ")} → ${newSchemes.join(", ")}`] : []),
    ...(old.timeoutMs !== next.timeoutMs ? [`timeoutMs ${old.timeoutMs ?? "domyślny"} → ${next.timeoutMs ?? "domyślny"}`] : []),
    ...(old.waitMs !== next.waitMs ? [`waitMs ${old.waitMs ?? 0} → ${next.waitMs ?? 0}`] : []),
    ...(canonical(old.theme) !== canonical(next.theme) ? [`theme ${canonical(old.theme) ?? "brak"} → ${canonical(next.theme) ?? "brak"}`] : []),
  ];
  if (!delta.length) throw new Error("niczego nie zmienia, a ponowna ocena tych samych kadrów nie jest naprawą");
  return delta.join("; ");
}

function preserveUseful(run: Run, completedOnly = false): string {
  const tips: string[] = [];
  const latest = new Map<string, WorkJob>();
  for (const job of run.work?.jobs ?? []) {
    if (job.resultCommit) {
      const prev = latest.get(job.id);
      if (!prev || job.attempt > prev.attempt) latest.set(job.id, job);
    }
    if ((!completedOnly || job.phase === "complete") && job.workspace && existsSync(job.workspace)) {
      try { tips.push(headCommit(job.workspace)); } catch { /* missing worktree is not a tip */ }
    }
  }
  for (const job of latest.values()) if (job.resultCommit) tips.push(job.resultCommit);
  const cwd = run.git?.path && existsSync(run.git.path) ? run.git.path : run.project;
  if (run.candidateSha && tips.every((sha) => commitContains(cwd, sha, run.candidateSha!))) return run.candidateSha;
  if (run.git && existsSync(run.git.path) && !currentMergeHead(run.git.path) && headCommit(run.git.path) === (run.candidateSha ?? run.git.startSha)) {
    const combined = combineWorkerTips(run.git, tips);
    if (combined) {
      if (run.candidateSha) {
        run.candidateSha = combined.sha; run.candidateTree = combined.tree;
      }
      return combined.sha;
    }
  }
  if (run.candidateSha) return run.candidateSha;
  const unique = [...new Set(tips)];
  if (unique.length === 1) return unique[0]!;
  throw new Error("target-conflict: no worker result to adopt");
}

function repairText(target: string, paths: string[], candidate: string | undefined, scope: string[]): string {
  return [
    "dociągnij cel i rozwiąż konflikt",
    `Repair on this same branch. Integrated candidate ${candidate ?? "missing"} is merged here first so every completed worker result is present.`,
    `Then, if MERGE_HEAD is absent, run exactly: git merge --no-edit ${target}`,
    `Conflict paths: ${paths.join(", ")}.`,
    `Primary repair outputs: ${scope.join(", ")}. Resolve necessary conflicts elsewhere in the repo too, and explain each extra path in your report; outputs are not a hard file boundary.`,
    "Resolve every conflicted path and commit the merge. This is not a merge into the original project. Do not push, reset, or use --force.",
  ].join("\n");
}

function repairWorker(run: Run, plan: WorkPlan, paths: string[]): string | undefined {
  if (!paths.length || run.attempt >= 2 || !run.candidateSha) return undefined;
  const counts = new Map<string, number>();
  for (const path of paths) {
    const matches = plan.tasks.filter((task) => task.outputs.some((output) => covers(output, path)));
    if (matches.length === 1) counts.set(matches[0]!.id, (counts.get(matches[0]!.id) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const seen = new Set<string>();
  for (const id of [...ranked.map(([id]) => id), ...plan.tasks.map((task) => task.id)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const job = [...(run.work?.jobs ?? [])].reverse().find((entry) => entry.id === id && entry.phase === "complete" && entry.resultCommit && entry.workspace && entry.branch);
    if (job) return id;
  }
  return undefined;
}

function markTargetTriage(run: Run, problem: string) {
  run.adoptedSha = preserveUseful(run);
  run.phase = "triage";
  run.requiresDecision = true;
  run.verdict = "FAIL";
  run.reason = "triage";
  run.problem = problem;
}

// Generated files in a catchup conflict: the controller regenerates them on a clean checkout of the merge after setup, in the job's slot.
// Why: S-19 task-photo-proof (client-app, 2026-10-27): a 14-minute worker round for src/db/database.types.ts (supabase gen types).
async function regenerate(directory: string, run: Run, brief: Brief, snapshot: string, paths: string[]): Promise<Record<string, string> | undefined> {
  const label = `regenerate-${evaluationLabel(run)}`;
  let checkout = "";
  try {
    checkout = createCheckout(run.project, snapshot, run.id);
    (run.checkouts ??= []).push(checkout); saveRun(directory, run);
    await setup(directory, run, brief, checkout, label);
    for (const [index, row] of (brief.generated ?? []).entries()) {
      if (!paths.includes(row.path)) continue;
      const ran = await runProcess({ argv: row.argv, cwd: checkout, env: workerEnv(), stdout: join(directory, "evidence", `${label}-${index}.stdout`), stderr: join(directory, "evidence", `${label}-${index}.stderr`), timeoutMs: timeoutMs(row.timeoutMs, defaultTimeouts.checkMs) });
      if (ran.exit !== 0) throw new Error(`${row.argv.join(" ")} exit ${ran.exit}`);
      if (!existsSync(join(checkout, row.path))) throw new Error(`${row.argv.join(" ")} nie zostawił ${row.path}`);
    }
    return Object.fromEntries(paths.map((path) => [path, readFileSync(join(checkout, path), "utf8")]));
  } catch (error) {
    (run.warnings ??= []).push(`Regeneracja ${paths.join(", ")} w dogonieniu nie wyszła (${error instanceof Error ? error.message : String(error)}; evidence/${label}-*), więc konflikt idzie do rundy workera.`);
    return undefined;
  } finally { try { if (checkout) removeCheckout(checkout); } catch { /* run.checkouts cleans it at the end */ } }
}

async function catchup(directory: string, run: Run, brief: Brief, plan: WorkPlan): Promise<"ready" | "correct" | "triage"> {
  if (!run.git) throw new Error("Catchup requires a Git workspace.");
  run.phase = "catchup"; saveRun(directory, run);
  const started = performance.now();
  try {
    const generated = brief.generated?.map((row) => row.path) ?? [];
    const candidate = await catchupTarget(run.project, run.git, generated, generated.length ? (snapshot, paths) => regenerate(directory, run, brief, snapshot, paths) : undefined);
    run.expectedHead = candidate.expectedHead;
    run.candidateSha = candidate.sha; run.candidateTree = candidate.tree;
    run.targetConflict = undefined; run.adoptedSha = undefined;
    if (candidate.resolved) (run.warnings ??= []).push(`Konflikt dogonienia w ${candidate.resolved.join(", ")} rozwiązał kontroler linia po linii (każda linia zmieniona po jednej stronie), bez rundy workera; wynik ocenią checki i arbiter.`);
    if (candidate.regenerated) (run.warnings ??= []).push(`Konflikt dogonienia w plikach generowanych ${candidate.regenerated.join(", ")} rozwiązał kontroler: wersja celu i ponowne generowanie (argv z generated briefu), bez rundy workera; wynik ocenią checki i arbiter.`);
    return "ready";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const conflict = /^merge-conflict: (.*?); target ([0-9a-f]{40})(; abort failed)?$/.exec(message);
    if (!conflict || conflict[3]) throw error;
    const paths = conflict[1]!.split(", ").filter(Boolean);
    const target = conflict[2]!;
    const owner = repairWorker(run, plan, paths);
    const command = `git merge --no-edit ${target}`;
    const scope = brief.outputs;
    run.targetConflict = { target, paths, owners: owner ? [owner] : [], command, scope };
    run.correctionTasks = undefined;
    if (!owner) {
      markTargetTriage(run, "Target conflict remained unresolved within the two correction rounds. Do not repeat automatically.");
      return "triage";
    }
    run.correction = repairText(target, paths, run.candidateSha, scope);
    run.adoptedSha = undefined;
    run.attempt++;
    run.phase = "worker";
    run.integrationStart = undefined;
    run.evaluationRevision = 0;
    run.verdict = undefined;
    return "correct";
  } finally { measure(run, "catchupMs", started); saveRun(directory, run); }
}

// Round 1+: the arbiter re-checks its own prior FAILs and the delta, not the whole candidate from scratch.
function secondReview(directory: string, run: Run, label: string): string {
  const fix = run.previewFix;
  if (fix && previewRetake(run)) {
    return `Second review after a preview fix without a new approval: the same candidate ${run.candidateSha} and tree ${run.candidateTree}; checks are reused from evaluation ${fix.from} (reusedFrom in checks-${label}.json). Only the controller screenshots are new: the preview changed (${fix.delta}) because your previous review said: ${fix.briefDefects.join("; ")}.\nYour previous review:\n${readFileSync(join(directory, "evidence", `arbiter-${fix.from}.json`), "utf8")}\nJudge every criterion again on the full schema; judge visual criteria only on the new screenshots listed below, never on the previous ones.\n\n`;
  }
  if (run.attempt < 1) return "";
  const previous = `${run.attempt - 1}${fix?.attempt === run.attempt - 1 ? "-preview-1" : ""}`;
  const prior = join(directory, "evidence", `arbiter-${previous}.json`);
  const source = join(directory, "evidence", `review-source-${previous}.json`);
  if (!existsSync(prior) || !existsSync(source)) return "";
  const delta = join(directory, "evidence", `delta-${label}.diff`);
  writeFileSync(delta, candidateDelta(run.project, JSON.parse(readFileSync(source, "utf8")).candidate, run.candidateSha!));
  return `Second review (round ${run.attempt}). Your previous review:\n${readFileSync(prior, "utf8")}\nDelta since that candidate: ${delta}\nRe-check every previously failed criterion and look for regressions in the delta. Also assess every current outOfScope path for necessity and risk. Other concerns that do not prove a broken acceptance criterion are notes, not FAIL; unnecessary or risky outOfScope changes explicitly require FAIL with the offending path in evidence.\n\n`;
}

// A full rebuild that failed stays requested: the next job of this repo rebuilds instead of falling back to the increment.
function pendingFull(project: string, self: string): boolean {
  const root = jobStateRoot(project);
  if (!existsSync(root)) return false;
  const runs = readdirSync(root).filter((id) => id !== self).flatMap((id) => {
    try { return [JSON.parse(readFileSync(join(root, id, "run.json"), "utf8")) as Run]; } catch { return []; }
  }).filter((other) => other.maps?.mode === "full").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  return !!runs.at(-1)?.maps?.problem;
}

function mapsFailed(run: Run, error: unknown) {
  run.maps!.problem = error instanceof Error ? error.message : String(error);
  run.maps!.sha = undefined;
  (run.warnings ??= []).push(`Mapy nieaktualne: ${run.maps!.problem}. Ląduje sam kandydat; epilog następnego joba w tym repo nadrobi mapy od ich ostatniego commita${run.maps!.mode === "full" ? ", a pełna przebudowa zostaje zamówiona" : ""}.`);
}

// Maps epilog after PASS, before the fast-forward: one landing of the candidate with the map commits, so parallel jobs see one target move.
// A failed epilog never fails the job: the candidate lands alone and the handoff says the maps are stale.
async function mapsEpilog(directory: string, run: Run, brief: Brief): Promise<string> {
  const candidate = run.candidateSha!, prior = run.maps;
  // Resume: only a finished epilog is reused; one interrupted mid-pawn runs again.
  if (prior?.candidate === candidate && (prior.sha || prior.problem)) return prior.sha ?? candidate;
  const scope = mapsScope(run.project, run.expectedHead!, candidate, brief.maps, pendingFull(run.project, run.id));
  if (!scope) return candidate;
  const started = performance.now();
  run.maps = { candidate, mode: scope.mode, dirty: dirtyPaths(run.project) };
  saveRun(directory, run);
  try {
    const checkout = createCheckout(run.project, candidate, run.id);
    (run.checkouts ??= []).push(checkout); saveRun(directory, run);
    // After a catch-up the evaluated map commits move onto the new candidate; the pawn runs again only on a conflict.
    const moved = !!prior?.sha && prior.sha !== prior.candidate && cherryPickMaps(checkout, prior.candidate, prior.sha);
    const hits = scope.mode === "full" ? [] : mapsHits(checkout, scope.from!, candidate);
    const workerNotes = collectWorkerNotes(run.work?.jobs);
    if (!moved && (scope.mode === "full" || hits.length || hasWorkerMapNotes(workerNotes))) {
      const mapsModel = run.models.maps ?? run.models.worker;
      const raw = await invokeAgent({
        directory, label: `maps-${evaluationLabel(run)}`, model: { ...mapsModel, prewalkInto: undefined }, role: "maps", cwd: checkout, writable: true,
        timeoutMs: mapsModel.timeoutMs ?? brief.timeouts?.agentMs, schema: mapsSchema, env: workerEnv(checkout),
        instructions: readFileSync(join(roles, "pawn.md"), "utf8") + "\n\n" + mapsTask(scope.mode, scope.from, candidate, hits, run.id, workerNotes),
        onUsage: (usage) => { run.metrics?.usage.push({ role: "maps", attempt: run.attempt, ...usage }); }, onWarning: warn(run, directory),
      });
      const outcome = agentJSON(raw, mapsModel) as { status?: string; report?: string };
      if (outcome?.status !== "ready") throw new Error(`pion zablokowany: ${outcome?.report ?? "brak raportu"}`);
    }
    mapsTip(checkout);
    commitStats(checkout, run.id);
    const tip = mapsTip(checkout);
    assertMapsCommits(checkout, run.expectedHead!, candidate, tip, mapsAllowed(scope.mode));
    run.maps.sha = tip;
  } catch (error) { mapsFailed(run, error); }
  finally { measure(run, "mapsMs", started); }
  saveRun(directory, run);
  return run.maps.sha ?? candidate;
}

async function landAndCheck(directory: string, run: Run, brief: Brief): Promise<boolean> {
  if (run.mode !== "integrate") return true;
  if (!run.git || !run.expectedHead || !run.candidateSha) throw new Error("Landing requires a Git candidate.");
  run.phase = "land"; saveRun(directory, run);
  let target = await mapsEpilog(directory, run, brief);
  const started = performance.now();
  let landed: LandResult;
  try {
    landed = await withLandLock(run.project, () => {
      assertPacket(directory, run);
      assertCandidate(run);
      assertWork(directory, run, brief);
      // The map commits are checked again under the lock, and target paths dirtied while the pawn worked keep them out.
      if (target !== run.candidateSha) {
        try {
          assertMapsCommits(run.project, run.expectedHead!, run.candidateSha!, target, mapsAllowed(run.maps!.mode));
          const fresh = dirtyPaths(run.project).filter((path) => !run.maps!.dirty?.includes(path));
          if (fresh.length) throw new Error(`w trakcie epilogu w celu pojawiły się zmiany: ${fresh.join(", ")}`);
        } catch (error) { mapsFailed(run, error); target = run.candidateSha!; saveRun(directory, run); }
      }
      const before = dirtyPaths(run.project);
      const result = landCandidate(run.project, run.git!, run.expectedHead!, target);
      if (result.status === "landed") {
        run.landedSha = result.sha; run.appliedCommit = result.sha;
        saveRun(directory, run);
        const fresh = dirtyPaths(run.project).filter((path) => !before.includes(path));
        if (fresh.length) throw new Error(`Po fast-forwardzie w celu pojawiły się nowe zmiany: ${fresh.join(", ")}.`);
      }
      return result;
    });
  } finally { measure(run, "landMs", started); saveRun(directory, run); }
  if (landed.status === "target-moved") return false;
  assertTargetHead(run.project, run.git, target);
  return true;
}

// Second target move after the evaluated catchup, only in Markdown files the candidate did not change (movedOnlyDisjointDocs):
// merge the new target into the candidate and land it by fast-forward without a new arbiter run. A conflict or a third move refuses as before.
async function landAfterDocsMove(directory: string, run: Run, brief: Brief): Promise<boolean> {
  if (!run.git || !run.expectedHead || !run.candidateSha) return false;
  const evaluated = run.candidateSha, from = run.expectedHead;
  if (!movedOnlyDisjointDocs(run.project, run.git, from, evaluated)) return false;
  let merged;
  try { merged = await catchupTarget(run.project, run.git); }
  catch (error) { if (/^merge-conflict: .*; target [0-9a-f]{40}$/.test(error instanceof Error ? error.message : "")) return false; throw error; }
  run.expectedHead = merged.expectedHead; run.candidateSha = merged.sha; run.candidateTree = merged.tree;
  (run.warnings ??= []).push(`Cel przesunął się drugi raz (${from.slice(0, 7)}..${merged.expectedHead.slice(0, 7)}) tylko w plikach .md, których kandydat nie zmieniał; kontroler scalił je i wylądował ocenionego kandydata ${evaluated.slice(0, 7)} jako ${merged.sha.slice(0, 7)} bez ponownej oceny arbitra.`);
  saveRun(directory, run);
  return landAndCheck(directory, run, brief);
}

// Undoing an applied landing with maps takes the whole range: the map commits first, then the job delta as before.
export function revertCommand(run: Pick<Run, "project" | "appliedCommit" | "expectedHead" | "candidateSha" | "maps">): string {
  const project = JSON.stringify(run.project), maps = run.maps?.sha && run.appliedCommit === run.maps.sha && run.maps.sha !== run.candidateSha;
  const job = `git -C ${project} ${revertArgs(run.project, maps ? run.candidateSha! : run.appliedCommit!, run.expectedHead!).join(" ")}`;
  return maps ? `git -C ${project} revert --no-edit ${run.candidateSha}..${run.appliedCommit} && ${job}` : job;
}

function cleanupComplete(run: Run, directory: string) {
  dropCheckTemporary(run, directory);
  for (const path of run.checkouts ?? []) removeCheckout(path);
  if (run.git) for (const path of new Set(run.work?.jobs.map((job) => job.workspace).filter(Boolean))) removeCheckout(path);
  if (run.git) removeCheckout(run.git.path);
  const sources: string[] = [];
  let predecessor = run.predecessor;
  const stateRoot = jobStateRoot(run.project);
  while (predecessor && !sources.includes(predecessor)) {
    sources.push(predecessor);
    const directory = join(stateRoot, predecessor);
    if (!existsSync(join(directory, "run.json"))) break;
    predecessor = loadRun(directory).predecessor;
  }
  if (sources.length) {
    const source = pruneJobs(run.project, false, (id) => sources.includes(id), sources, true);
    const blocked = source.kept.filter(({ reason }) => !reason.endsWith("; worktree removed") && !reason.endsWith("; branch kept"));
    if (blocked.length) throw new Error(`job źródłowy ${run.predecessor}: ${blocked.map((row) => `${row.branch} (${row.reason})`).join("; ")}`);
  }
}

// A missing ref is acceptance (pruned branch). Any other git failure is not: swallowing it hid a live job (trop 3).
function branchMissing(run: Run): boolean | "error" {
  if (!run.git?.branch) return false;
  try { targetHead(run.project, run.git.branch); return false; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /Needed a single revision|not a valid ref|unknown revision|invalid object name|ambiguous argument/i.test(message) ? true : "error";
  }
}

function acceptance(run: Run): "accepted" | "pending" | "unreadable" {
  if (run.phase !== "complete") return "pending";
  const missing = branchMissing(run);
  if (missing === "error") return "unreadable";
  if (missing === true) return "accepted";
  const sha = run.landedSha ?? run.candidateSha;
  if (!run.targetBranch || !sha) return "pending";
  try { return commitContains(run.project, sha, targetHead(run.project, run.targetBranch)) ? "accepted" : "pending"; }
  catch { return "unreadable"; }
}

// Controller startup writes its PID within seconds. 60s covers a slow pane run without a second controller.
const startWindowMs = 60_000;

// No PID is "gone" only with proof a second controller cannot already be starting.
// Socket identity is this gate, not paneIdle: a foreign socket is unknown, and paneIdle would only see this server.
// launchFailed skips the clock only. An idle pane is already required above: a command that took the foreground is not idle.
function controllerGone(run: Run): boolean {
  if (run.controller || !sameServer(run) || paneIdle(run) !== true || liveStartSlot(run.project, run.id)) return false;
  if (run.launchFailed) return true;
  const age = Date.now() - Date.parse(run.updatedAt);
  return Number.isFinite(age) && age > startWindowMs;
}

function nextStep(run: Run) {
  if (run.phase === "complete") {
    const state = acceptance(run);
    if (state === "accepted") return { instruction: `Wynik jest w ${run.targetBranch ?? "celu"}; Do przyjęcia jest puste.`, command: `${entry()} status ${JSON.stringify(run.project)} --id ${run.id}` };
    if (state === "unreadable") return { instruction: "Nie można odczytać gałęzi albo SHA w celu; nie traktuj joba jako przyjętego.", command: `${entry()} status ${JSON.stringify(run.project)} --id ${run.id}` };
  }
  const reason = run.phase === "complete" ? "complete" : run.phase === "triage" ? "triage" :
    run.reason ?? (run.requiresDecision ? "decision" : run.phase === "blocked" ? failureReason(run.problem ?? "") : "controller-running");
  const directory = join(jobStateRoot(run.project), run.id);
  const step = guidance(reason === "brief-defect" && "from" in previewFixBlocker(directory, run) ? "preview-defect" : reason, { project: run.project, id: run.id, directory, briefSource: run.briefSource });
  const reset = reason === "rate-limit" ? /; reset ([^;]+);/.exec(run.problem ?? "")?.[1] : undefined;
  return reset ? { ...step, instruction: `${step.instruction} Reset limitu: ${reset}.` } : step;
}

// A blocked handoff keeps the arbiter's ✓ (holidays-manual 2026-10-25: 6/7 PASS showed seven ✗); a red corrected preview has no review of
// its own label yet, so it keeps the review it repairs.
function lastReview(directory: string, run: Run, brief: Brief): Review | undefined {
  for (const label of [evaluationLabel(run), ...(previewRetake(run) ? [run.previewFix!.from] : [])]) {
    try { return validateReview(evidenceJSON(directory, `arbiter-${label}.json`), brief, run.candidateSha ?? ""); }
    catch { /* next label */ }
  }
}

function report(directory: string, run: Run, brief: Brief, review?: Review) {
  finishMetrics(run);
  const next = nextStep(run);
  if ((run.requiresDecision || run.phase === "triage") && !run.briefSource && !existsSync(join(directory, "decision-brief.json"))) {
    writeFileSync(join(directory, "decision-brief.json"), JSON.stringify(brief, null, 2));
  }
  const verdict = run.phase === "complete" ? "GOTOWE" : run.phase === "triage" ? "NIEZALICZONE" : run.phase === "blocked" ? "ZABLOKOWANE" : "W TOKU";
  const player = playerReport(run.work?.jobs);
  let lessonsTotalWords = 0;
  try {
    const lessonsTree = run.git?.path && existsSync(run.git.path) ? run.git.path : run.project;
    lessonsTotalWords = selectLessons(lessonsTree, brief).totalWords;
  } catch { /* missing or unreadable directory never breaks report generation */ }
  const candidates = lessonCandidatesSection({
    attempt: run.attempt,
    hadTargetConflict: Boolean(run.targetConflict),
    outOfScope: run.outOfScope,
    workerNotes: collectWorkerNotes(run.work?.jobs),
    lessonsTotalWords,
    lessonsBudget: lessonsWordBudget,
  });
  const content = [
    player.declaration,
    `${verdict} — ${next.instruction}`,
    `Co zrobić: ${next.command}`,
    "",
    ...brief.acceptance.map((criterion) => {
      const result = review?.criteria.find((row) => row.id === criterion.id);
      return `${result?.passed ? "✓" : "✗"} ${criterion.id}: ${(result?.evidence ?? `Brak potwierdzenia: ${criterion.requirement}`).replace(/\s+/g, " ").trim()}`;
    }),
    ...(run.outOfScope?.length ? ["", "## Poza zakresem głównym", ...run.outOfScope.map((path) => `- ${JSON.stringify(path)}`)] : []),
    "", "## Szczegóły", "",
    `Job: ${run.id}. Cel: ${brief.goal}`,
    `Stan: ${run.phase}. Ocena kandydata: ${run.redChecks ? `bez arbitra, czerwony check: ${run.redChecks.join(", ")}` : run.verdict ?? "brak"}. Zgoda: ${run.approval}`,
    ...(run.previewFix ? [`Podgląd poprawiony bez nowej zgody: ${run.previewFix.delta}; kryteria i checki bez zmian (evidence/preview-fix-1.json).`] : []),
    `Kandydat: ${run.git?.branch ?? "brak"}. Wersja: ${run.candidateSha ?? "brak"}.`,
    ...(run.candidateTree ? [`Tree: ${run.candidateTree}; tryb: ${run.mode}`] : []),
    run.landedSha
      ? `Scalone lokalnie do ${run.targetBranch} jako ${run.landedSha}, nie wypchnięte, czeka na Twoje przyjmuję.`
      : "Wynik jest kandydatem bez scalenia do celu; nie oznacza odbioru ani publikacji.",
    ...(run.metrics ? ["", "| Etap | sekundy |", "|---|---:|",
      ...Object.entries(run.metrics.stages).map(([stage, duration]) => `| ${stage.replace(/Ms$/, "")} | ${Math.round(duration / 1000)} |`),
      `| razem | ${Math.round(run.metrics.totalMs / 1000)} |`, `Rundy wykonania: ${run.metrics.rounds}.`] : []),
    "",
    ...(run.candidateSha ? [`git show ${run.landedSha ?? run.candidateSha} — trwały wynik${run.landedSha ? ` w ${run.targetBranch}` : ` na gałęzi ${run.git?.branch}`}`] : ["Brak utrwalonego wspólnego kandydata."]),
    ...(run.maps?.sha && run.maps.sha !== run.maps.candidate ? [`git -C ${JSON.stringify(run.project)} log --oneline ${run.maps.candidate}..${run.maps.sha} — commity map bez arbitra (sprawdził je kontroler)`,
      ...(mapsChanged(run.project, run.maps.candidate, run.maps.sha).includes("AGENTS.md") ? [`git -C ${JSON.stringify(run.project)} diff ${run.maps.candidate} ${run.maps.sha} -- AGENTS.md — pion zmienił AGENTS.md`] : [])] : []),
    ...(run.work ? ["allocation/plan.json — podział i zależności zatwierdzonego zakresu"] : []),
    "evidence/queen-0.stdout — uzasadnienie królowej",
    ...(run.work?.jobs.filter((job) => job.startedAt).map((job) => `evidence/worker-${job.attempt}-${job.id}.stdout — raport właściciela ${job.id}, runda ${job.attempt}`) ?? []),
    ...[`integration-${run.attempt}.json`, `out-of-scope-${evaluationLabel(run)}.json`, `checks-${evaluationLabel(run)}.json`, `arbiter-${evaluationLabel(run)}.json`]
      .filter((path) => existsSync(join(directory, "evidence", path))).map((path) => `evidence/${path} — dowód wykonanego etapu`),
    ...(existsSync(join(directory, "evidence")) ? readdirSync(join(directory, "evidence")).filter((name) => /^maps-.*\.(prompt\.md|stdout)$/.test(name)).map((name) => `evidence/${name} — epilog map`) : []),
    "", run.problem ?? "Bez push, deploy, publikacji i odbioru gracza.",
    ...(run.warnings?.map((warning) => `Ostrzeżenie: ${warning}`) ?? []),
    ...fullCheckLines(run),
    ...(run.phase === "blocked" && run.appliedCommit ? [`Zastosowano appliedCommit=${run.appliedCommit}; bez automatycznego cofania. Do decyzji gracza: ${revertCommand(run)}.`] : []),
    ...candidates,
    ...(player.selfCheck.length ? ["", "Sprawdź sam:", ...player.selfCheck.map((step, index) => `${index + 1}. ${step}`)] : []),
  ].join("\n") + "\n";
  writeFileSync(join(directory, "handoff.md"), content);
  writeMap(directory);
}

async function execute(directory: string, token: string, recover = false) {
  let run: Run | undefined;
  let brief: Brief | undefined;
  try {
    run = loadRun(directory);
    if (run.token !== token || !sameServer(run)) throw new Error("Wrong execution identity or Herdr server.");
    process.env.CAISSA_SLOT = String(run.slot ?? 0); // Every job process inherits it: setup, worker, preview, maps; checks get it explicitly.
    closeSync(openSync(join(directory, "controller.claim"), "wx"));
    run.controller = process.pid;
    run.controllerStart = processStart(process.pid);
    run.metrics ??= { startedAt: run.approvedAt, totalMs: 0, rounds: 0, stages: { setupColdMs: 0, setupWarmMs: 0, queenMs: 0, workerMs: 0, checksMs: 0, arbiterMs: 0, catchupMs: 0, landMs: 0 }, usage: [] };
    saveRun(directory, run);
    brief = assertPacket(directory, run);
    if (sanitizeCheckLimits(run, brief)) saveRun(directory, run);
    // The approved packet stays byte for byte; the fixed preview lives in run state (resume --preview) and applies from here on.
    if (run.previewFix) brief = { ...brief, preview: run.previewFix.preview };
    validateWorkerTools(run.models.worker, brief.tools);
    workerSkillSettings(run.models.worker, run.project, brief.skills);
    workerMcpConfigs(run.models.worker, run.project, brief.mcp);
    report(directory, run, brief);
    if (!run.gitBase) throw new Error("Delivery requires a Git base commit.");
    if (recover && run.git && ["worker", "integration", "catchup"].includes(run.phase)) {
      if (existsSync(run.git.path)) abortOwnMerge(run.project, run.git);
      for (const job of run.work?.jobs ?? []) {
        if (job.attempt !== run.attempt || !job.branch || !job.workspace || !existsSync(job.workspace)) continue;
        abortOwnMerge(run.project, { ...run.git, branch: job.branch, path: job.workspace, startSha: job.startSha ?? run.git.baseSha }, run.targetConflict?.owners.includes(job.id) ? run.targetConflict.target : undefined);
      }
    }
    saveRun(directory, run);
    if (!run.git) {
      run.phase = "setup"; saveRun(directory, run);
      try { run.git = recoverWorkspace(run.project, run.id, run.gitBase); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("workspace-missing:")) throw error;
        run.git = createWorkspace(run.project, run.id, run.gitBase);
      }
      saveRun(directory, run);
    }
    if (run.phase === "setup") await setup(directory, run, brief, run.git.path, "worker");
    const packet = JSON.stringify(brief, null, 2) + approvedDecisions(directory);
    let plan = assertWork(directory, run, brief);
    if (!plan) {
      run.phase = "queen"; saveRun(directory, run);
      const queenStarted = performance.now();
      let decision: WorkPlan | QueenRefusal;
      let assignments: { output: string; taskId: string }[] = [];
      try {
        const extraContext = projectDirectionBlock(run.git.path, directionBudget, brief.inputs) + parallelAwarenessBlock({
          root: dirname(directory),
          selfId: run.id,
          project: run.project,
          ownOutputs: brief.outputs,
          sourceStatus: run.gitBase?.sourceStatus,
        });
        const planning = queenPlanningPrompt(directory, brief.inputs, packet, queenPlanningInputBudget, extraContext);
        decision = await invokeValidated(directory, run, "queen", planning.prompt, directory, queenResultSchema, (value) => {
          const result = validateQueenResult(value, { ...brief!, outputs: [] });
          if ("status" in result) return result;
          const repaired = assignUnownedOutputs(result, brief!);
          assignments = repaired.assignments;
          return repaired.plan;
        }, brief.timeouts?.agentMs);
      } finally { measure(run, "queenMs", queenStarted); saveMetrics(directory, run); }
      if ("status" in decision) { run.requiresDecision = true; run.reason = "queen-refused"; saveRun(directory, run); throw new Error(`Queen refused: ${decision.reason}\nMissing prerequisites: ${decision.missing.join("; ")}`); }
      plan = decision;
      if (assignments.length) run.warnings = [...(run.warnings ?? []), ...assignments.map(({ output, taskId }) => `Kontroler przydzielił zatwierdzone wyjście ${output} zadaniu ${taskId}.`)];
      mkdirSync(join(directory, "allocation"), { recursive: true });
      writeFileSync(join(directory, "allocation/plan.json"), JSON.stringify(plan, null, 2));
      run.work = { planDigest: manifest(join(directory, "allocation")).digest, jobs: [] };
      run.phase = "worker"; saveRun(directory, run);
    }
    let correction = run.correction ?? "";
    attempts: for (; run.attempt <= 2;) {
      correction = run.correction ?? "";
      if (run.metrics) run.metrics.rounds = run.attempt + 1;
      if (["worker", "integration", "queen", "setup"].includes(run.phase)) {
        const workerStarted = performance.now();
        try { await executeGitWorkers(directory, run, brief, plan, correction); }
        finally { measure(run, "workerMs", workerStarted); saveMetrics(directory, run); }
        if (run.phase === "triage") {
          report(directory, run, brief);
          recordLedger(directory);
          break attempts;
        }
        if (run.phase === "worker") continue;
      }
      for (;;) {
        const caught = ["checks", "arbiter", "land"].includes(run.phase) ? "ready" : await catchup(directory, run, brief, plan);
        if (caught === "correct") break;
        if (caught === "triage") {
          report(directory, run, brief);
          recordLedger(directory);
          break attempts;
        }
        if (!run.git || !run.candidateSha) throw new Error("Missing committed candidate.");
        const label = evaluationLabel(run);
        const digest = run.candidateSha;
        const base = run.expectedHead ?? run.git.baseSha;
        run.outOfScope = candidateScope(run, brief, base, digest);
        const scopeEvidence = join(directory, "evidence", `out-of-scope-${label}.json`);
        const scopeDelta = run.outOfScope.length ? join(directory, "evidence", `scope-delta-${label}.diff`) : undefined;
        if (scopeDelta) writeFileSync(scopeDelta, candidateDelta(run.project, base, digest));
        const workerReports = run.work?.jobs.filter((job) => job.startedAt).map((job) => join(directory, "evidence", `worker-${job.attempt}-${job.id}.stdout`)) ?? [];
        writeFileSync(scopeEvidence, JSON.stringify({ candidate: digest, base, outOfScope: run.outOfScope, delta: scopeDelta, workerReports }, null, 2));
        saveRun(directory, run);
        let checks: CheckResult[], review: Review | undefined;
        const adopted = run.phase === "land" ? undefined : savedVerdict(directory, brief, digest, label);
        if (run.phase === "land") {
          checks = JSON.parse(readFileSync(join(directory, "evidence", `checks-${label}.json`), "utf8"));
          review = validateReview(JSON.parse(readFileSync(join(directory, "evidence", `arbiter-${label}.json`), "utf8")), brief, digest);
        } else if (adopted) {
          checks = adopted.checks;
          review = adopted.review;
          const red = checks.filter((check) => check.exit !== 0).map((check) => `${check.name} (exit ${check.exit})`);
          run.redChecks = red.length ? red : undefined;
          saveRun(directory, run);
        } else {
          run.phase = "checks"; saveRun(directory, run);
          const checksStarted = performance.now();
          const setupMsBefore = run.metrics ? run.metrics.stages.setupColdMs + run.metrics.stages.setupWarmMs : 0;
          try { checks = await heavy(() => executeChecks(directory, brief!, label, run!)); }
          finally {
            measure(run, "checksMs", checksStarted);
            if (run.metrics) run.metrics.stages.checksMs -= run.metrics.stages.setupColdMs + run.metrics.stages.setupWarmMs - setupMsBefore;
            saveMetrics(directory, run);
          }
          const red = checks.filter((check) => check.exit !== 0).map((check) => `${check.name} (exit ${check.exit})`);
          run.redChecks = red.length ? red : undefined;
          // A broken corrected recipe is the king's to fix: no correction round, attempt unchanged, resume --preview again.
          const preview = previewRetake(run) && checks.find((check) => check.exit !== 0);
          if (preview) {
            run.reason = "preview-failed"; saveRun(directory, run);
            throw new Error(`preview-failed: ${preview.problem ?? `exit ${preview.exit}`}; workerzy nie startują, attempt bez zmian. Ogon wyjścia:\n${outputTail(directory, preview)}`);
          }
          // S-15 channel-videos (client-app, 2026-10-24): Docker went down, test-db/test-race/test-realtime were red in rounds 1 and 2 on good code, and two corrections ended in triage.
          // Red on the job's base too means the environment, not the candidate: stop for a fix and resume instead of a correction round.
          const base = run.redChecks && (await heavy(() => baselineChecks(run!.project, brief!, run!.git!.baseSha, brief!.checks.filter((check) => checks.some((result) => result.name === check.name && result.exit !== 0)), (check) => checkLimit(run!, brief!, brief!.checks.indexOf(check))))).red;
          if (base) {
            run.reason = "environment"; saveRun(directory, run);
            // Q23: a timeout on the base proves no red base; the stop stays (no correction round for a machine limit), only the diagnosis changes.
            if (base.timeoutMs !== undefined) throw new Error(`environment: check ${base.name} przekroczył limit ${seconds(base.timeoutMs)} s na bazie joba (${run.git.baseSha.slice(0, 7)}): to limit tej maszyny, nie dowód czerwonej bazy; kandydat był czerwony w limicie. Odciąż maszynę i wznów; wyższy timeoutMs wymaga nowego joba z poprawionym briefem, bo resume czyta zatwierdzony brief. Ogon wyjścia:\n${base.tail || "(pusto)"}`);
            throw new Error(`environment: check ${base.name} jest czerwony (exit ${base.exit}) także na bazie joba (${run.git.baseSha.slice(0, 7)}): kandydat nie jest winny; przyczyna leży w bazie albo środowisku (np. test zależny od daty lub godziny, usługa, port). Ogon wyjścia:\n${base.tail || "(pusto)"}`);
          }
        }
        // Red mandatory check = FAIL without the arbiter: 11 of 13 job FAILs only repeated it (client-app F-02 app-shell-and-design-tokens: lint exit 1, arbiter-0.json FAIL a-guard).
        if (!review && !run.redChecks) {
          run.phase = "arbiter"; saveRun(directory, run);
          const schema = reviewSchema(digest, brief);
          const arbiterStarted = performance.now();
          let reviewCheckout: string | undefined;
          try {
            reviewCheckout = createCheckout(run.project, run.candidateSha, run.id);
            (run.checkouts ??= []).push(reviewCheckout); saveRun(directory, run);
            assertCleanCheckout(reviewCheckout, run.candidateSha);
            const reviewPath = reviewCheckout;
            writeFileSync(join(directory, "evidence", `review-source-${label}.json`), JSON.stringify({ candidate: digest, tree: run.candidateTree, path: reviewPath }));
            const player = playerReport(run.work?.jobs);
            const reviewAttempt = run.attempt;
            const arbiterDirection = projectDirectionBlock(reviewPath);
            review = await invokeValidated(directory, run, "arbiter", `Approved outcome:\n${packet}${arbiterDirection}\n\n${secondReview(directory, run, label)}Read the actual candidate files at ${reviewPath}. Candidate identity: ${digest}. Skip cache and build output; check export uses, links and terms.\n${player.declaration}\nDeklaracje workerów: ${JSON.stringify(run.work?.jobs.filter(job => job.attempt === reviewAttempt).map(job => ({ task: job.id, ...job.outcome })))}.\nOceń deklarację prawdziwego przebiegu z raportem i dowodami. „tak” bez śladu = uwaga w criteria.evidence, nie automatyczny FAIL, chyba że kryterium briefu wymaga prawdziwego przebiegu.\n${brief.tools?.includes("browser") ? `Zrzuty podglądu kandydata zrobione przez kontroler (kryteria wizualne oceniaj tylko na nich; zrzuty i raporty workerów to wskazówka, nie dowód): ${JSON.stringify(screenshots(directory, label))}. Nazwa pliku to żądana ścieżka; ekran logowania albo inne przekierowanie zamiast tego widoku = FAIL kryterium wizualnego z nazwą pliku.\n` : ""}outOfScope (paths outside the primary outputs): ${JSON.stringify(run.outOfScope)}.\nUntracked files the controller committed from worker outputs: ${JSON.stringify(run.work?.jobs.filter(job => job.attempt === reviewAttempt).flatMap(job => job.committedUntracked ?? []))}.\nRead ${scopeEvidence} for the candidate diff and worker reports. Judge whether every listed path is necessary for the approved goal. A path being outside outputs is not itself a failure; an unnecessary or risky extra change requires verdict FAIL with its exact path and concrete reason in criteria evidence, even if acceptance criteria otherwise pass.\nRead ${join(directory, "evidence", `checks-${label}.json`)} and referenced command outputs. A code behavior criterion without evidence from an executed check is FAIL, even if the source looks correct. Each criterion names its proof: checks are judged on the results of exactly those checks, screens on the controller screenshots, files on reading those files.\nUse the exact identity in candidate. Include every acceptance ID exactly once with concrete observed evidence. Do not edit artifacts. Missing evidence must not become PASS.\nReturn ONLY a JSON object matching this schema:\n${JSON.stringify(schema)}`, reviewPath, schema, (value) => validateReview(value, brief!, digest), brief.timeouts?.agentMs);
            if (reviewCheckout) assertCleanCheckout(reviewCheckout, run.candidateSha!);
          } finally {
            measure(run, "arbiterMs", arbiterStarted); saveMetrics(directory, run);
          }
          writeFileSync(join(directory, "evidence", `arbiter-${label}.json`), JSON.stringify(review, null, 2));
          if (previewRetake(run)) { run.previewFix!.evaluated = true; saveRun(directory, run); }
        }
        const disposition = reviewDisposition(review, checks, run.attempt);
        run.verdict = disposition === "complete" ? "PASS" : "FAIL";
        if (run.evaluationRevision && disposition !== "complete") {
          run.requiresDecision = true; run.reason = "catchup-checks-failed"; saveRun(directory, run);
          throw new Error(`catchup-checks-failed: see evidence/checks-${label}.json${review ? ` and evidence/arbiter-${label}.json` : ""}; attempt unchanged.`);
        }
        if (disposition === "complete" && !await landAndCheck(directory, run, brief)) {
          // A second move that only touched Markdown the candidate did not change: merge it in and land the same PASS, without re-evaluation.
          if (!(run.evaluationRevision === 1 && await landAfterDocsMove(directory, run, brief))) {
            if (run.evaluationRevision) {
              run.requiresDecision = true; run.reason = "target-moved";
              throw new Error("target-moved: target changed a second time after candidate evaluation.");
            }
            run.evaluationRevision = 1; saveRun(directory, run);
            run.phase = "catchup"; saveRun(directory, run); continue;
          }
        }
        const defects = review?.criteria.filter((criterion) => !criterion.passed);
        if (disposition !== "complete" && defects?.length && defects.every((criterion) => criterion.briefDefect)) {
          run.requiresDecision = true; run.reason = "brief-defect"; saveRun(directory, run);
          throw new Error(`brief-defect: arbiter says workers cannot pass ${defects.map((criterion) => `${criterion.id} (${criterion.briefDefect})`).join("; ")}. Fix the brief; a correction round would not help.`);
        }
        if (disposition !== "correct") {
          run.phase = disposition;
          if (disposition === "triage") {
            run.requiresDecision = true; run.reason = "triage";
            run.problem = `Mandatory criteria remain unmet after two correction rounds.${run.redChecks ? ` No arbiter in the last round: red checks ${run.redChecks.join(", ")}.` : ""} Do not weaken criteria or repeat automatically.`;
          }
          saveRun(directory, run);
          report(directory, run, brief, review);
          if (disposition === "complete") rmSync(join(directory, "failure.json"), { force: true });
          recordLedger(directory);
          if (disposition === "complete") {
            await wake(directory, run);
            for (const operation of ["worktree", "panel"] as const) {
              try {
                if (operation === "worktree") cleanupComplete(run, directory);
                else { closePane(run, true, () => saveRun(directory, run!)); saveRun(directory, run); }
              } catch (error) {
                (run.warnings ??= []).push(`Wynik jest gotowy, ale sprzątanie ${operation} nie powiodło się: ${error instanceof Error ? error.message : String(error)}`);
                saveRun(directory, run);
                report(directory, run, brief, review);
              }
            }
          }
          break attempts;
        }
        correction = `Correction round ${run.attempt + 1}. Fix the failed criteria and preserve the rest. ${defects?.some((criterion) => criterion.briefDefect) ? "Skip criteria with briefDefect: only a changed brief fixes them. " : ""}${review ? `Prior review:\n${JSON.stringify(review)}` : `No arbiter review this round: red checks ${run.redChecks!.join(", ")}.`}\nActual command results:\n${JSON.stringify(checks.map((check) => ({ name: check.name, argv: check.argv, exit: check.exit, stdout: checkLogExcerpt(directory, check.stdout), stderr: checkLogExcerpt(directory, check.stderr) })))}`;
        const owners = review && correctionOwners(plan, review);
        if (review && !owners) (run.warnings ??= []).push(`Poprawka ${run.attempt + 1} poszła do wszystkich zadań: żaden oblany dowód nie wskazał zadania (id kryterium ani pliku z outputs).`);
        run.correctionTasks = review ? owners ?? plan.tasks.map((task) => task.id) : undefined;
        run.correction = correction;
        run.attempt++;
        run.phase = "worker"; run.integrationStart = undefined;
        saveRun(directory, run);
        break;
      }
    }
  } catch (error) {
    recordFailure(directory, error, run?.phase ?? "initialization");
    const message = error instanceof Error ? error.message : String(error);
    try {
      if (run?.token === token && run.phase !== "complete") {
        const checkpoint = run.phase === "blocked" ? run.resumePhase : run.phase;
        const modelStarted = run.modelStarted;
        const reason = run.reason ?? failureReason(message);
        const requiresDecision = run.requiresDecision || decisionReasons.includes(reason);
        run = blockState<Run>(join(directory, "run.json"), token, error);
        if (run.token === token) {
          run.modelStarted ||= modelStarted;
          run.reason = reason;
          run.requiresDecision ||= requiresDecision;
          run.resumePhase = checkpoint;
          run.retryable = !run.modelStarted && !run.git;
          finishMetrics(run);
          saveRun(directory, run);
          recordLedger(directory);
          if (brief) report(directory, run, brief, lastReview(directory, run, brief));
          else writeFileSync(join(directory, "handoff.md"), `Prawdziwy przebieg: nieznany — Nie udało się odczytać briefu.\n${nextStep(run).instruction}\n${nextStep(run).command}\n\n${message}\n`);
        }
      }
    } catch (secondary) {
      console.error(`Nie udało się zapisać dodatkowych śladów: ${secondary instanceof Error ? secondary.message : String(secondary)}`);
    }
    console.error(message);
    process.exitCode = 1;
  }
  if (!run) return;
  console.log(`CAISSA RESULT ${run.id}: ${run.phase}; ${join(directory, "handoff.md")}`);
  if (run.phase !== "complete") process.exitCode = 1;
  if (run.token === token && run.phase !== "complete") await wake(directory, run);
}

// The controller is still this process. jobAction matches status now, so the king is not told to resume or --from while that refusal would fire.
async function wake(directory: string, run: Run) {
  const next = jobAction(directory, run).action;
  const failure = await wakeKing(run.kingPane, `${run.id}: ${next.instruction} ${next.command}`, join(directory, "evidence/wake.json"));
  if (failure) { (run.warnings ??= []).push(failure); saveRun(directory, run); }
}

// One exit-map action for status, inbox and wake.
function jobAction(directory: string, run: Run) {
  const successor = successorId(directory, run);
  let integrity = "valid";
  let problem = run.problem;
  try {
    const brief = assertPacket(directory, run);
    assertWork(directory, run, brief);
    if (run.candidateSha) assertCandidate(run);
  } catch (error) {
    integrity = "invalid";
    problem = error instanceof Error ? error.message : String(error);
  }
  const seen = observedController(run, directory, Boolean(run.gitBase));
  const controller = controllerGone(run) ? "stopped" as const : seen;
  let resumable = integrity === "valid" && Boolean(run.gitBase) && Boolean(run.resumePhase) && !run.requiresDecision && !decisionReasons.includes(run.reason ?? "failure") && controller === "stopped" && !["complete", "triage"].includes(run.phase);
  let processesRunning = false;
  if (resumable) {
    try { assertProcessesStopped(directory, run.work?.jobs); }
    catch (error) { processesRunning = true; resumable = false; problem ??= error instanceof Error ? error.message : String(error); }
  }
  const waiting = seen === "running" && run.phase !== "complete";
  const action = waiting ? guidance("controller-running", { project: run.project, id: run.id, directory }) :
    run.reason === "stopped" || successor ? guidance(successor ? "superseded" : "stopped", { project: run.project, id: run.id, directory }) :
    run.requiresDecision || decisionReasons.includes(run.reason ?? "failure") || run.phase === "triage" || run.phase === "complete" ? nextStep(run) :
    integrity !== "valid" ? guidance("state-invalid", { project: run.project, id: run.id, directory }) :
    resumable ? nextStep({ ...run, phase: "blocked" }) :
    guidance(controller === "unknown" ? "controller-unknown" : controller === "running" ? "controller-running" : processesRunning ? "processes-running" : "controller-stopped", { project: run.project, id: run.id, directory });
  return { integrity, problem, controller, action };
}

function status(directory: string) {
  const run = loadRun(directory);
  const job = jobAction(directory, run);
  const { integrity, controller, action } = job;
  let problem = job.problem;
  const next = action.command;
  if (!terminalPhases.includes(run.phase) && controller !== "running") {
    if (!run.controller && run.phase === "queued") {
      if (!controllerGone(run)) {
        const age = Date.now() - Date.parse(run.updatedAt);
        problem ??= Number.isFinite(age) && age <= startWindowMs
          ? "Kontroler jeszcze startuje; odczytaj status za chwilę."
          : "Nie można potwierdzić, czy kontroler wystartował; sprawdź panel joba na tym serwerze.";
      }
    } else problem ??= "Controller interrupted; preserve checkpoints and resume only after all processes stop.";
  }
  const reconcile = run.phase !== "complete" ? next : undefined;
  const result = { id: run.id, phase: run.phase, attempt: run.attempt, controller, integrity, verdict: integrity === "valid" ? run.verdict : undefined, candidate: run.candidatePath, digest: run.candidateSha, tree: run.candidateTree, git: run.git, metrics: run.metrics, pane: run.pane, slot: run.slot ?? 0, closed: run.closed ?? false, problem, reconciliation: reconcile, retryable: run.retryable ?? false, workers: run.work?.jobs.map(({ id, attempt, phase, workspace, pid, startedAt, finishedAt, problem, branch, startSha, resultCommit, resultTree, dependencies }) => ({ id, attempt, phase, workspace, pid, startedAt, finishedAt, problem, branch, startSha, resultCommit, resultTree, dependencies })), report: existsSync(join(directory, "handoff.md")) ? join(directory, "handoff.md") : undefined, map: join(directory, "mapa.html") };
  const failure = readFailure(directory);
  // After a landing or `blocked` the king fills a free slot with a ready plan (S-25 waited idle behind S-19, client-app 2026-10-27).
  let slots: string | undefined;
  if (["complete", "blocked"].includes(run.phase)) {
    try {
      const declared = declaredSlots(run.project), free = freeSlots(jobStateRoot(run.project), declared, slotHolderLive(jobStateRoot(run.project)));
      if (free) slots = `wolne sloty: ${free} z ${declared} — gotowy plan bez zależności od jobów w toku i bez wspólnych outputs startuj od razu`;
    } catch { /* a hint only */ }
  }
  // Both live jobs changed the same file: the second to land meets a catch-up conflict, so the king can decide before it.
  let overlaps: string[] | undefined;
  if (!terminalPhases.includes(run.phase) && run.gitBase) {
    try {
      const mine = new Set(jobChanges(run.project, run.id, run.targetBranch ?? run.gitBase.baseBranch));
      if (mine.size) overlaps = overlapWarnings(dirname(directory), run.id, run.project, (path) => mine.has(path));
    } catch { /* a hint only */ }
  }
  console.log(JSON.stringify({ ...result, failure, reason: run.reason, warnings: run.warnings, overlaps: overlaps?.length ? overlaps : undefined, fullChecks: fullCheckLines(run).length ? fullCheckLines(run) : undefined, instruction: action.instruction, next: run.phase !== "complete" ? next : undefined, slots, mode: run.mode, targetBranch: run.targetBranch, expectedHead: run.expectedHead, candidateSha: run.candidateSha, landedSha: run.landedSha, appliedCommit: run.appliedCommit, evaluationRevision: run.evaluationRevision }, null, 2));
  if (integrity !== "valid" || ["triage", "blocked"].includes(run.phase) || (!terminalPhases.includes(run.phase) && controller !== "running")) process.exitCode = 1;
  return run;
}


function successorId(directory: string, run: Run): string | undefined {
  const root = dirname(directory);
  for (const id of readdirSync(root)) {
    if (id === run.id || !existsSync(join(root, id, "run.json"))) continue;
    try {
      const other = loadRun(join(root, id));
      if (other.predecessor === run.id) return id;
      if (other.approvedAt <= run.approvedAt) continue;
      if (run.briefSource && other.briefSource === run.briefSource) return id;
      const brief = join(directory, "approved/brief.json"), otherBrief = join(root, id, "approved/brief.json");
      if (existsSync(brief) && existsSync(otherBrief) && readFileSync(brief).equals(readFileSync(otherBrief))) return id;
    } catch { /* Unreadable states do not supersede usable work. */ }
  }
}
// Inbox for one repository: every job that still needs the player, each with one next command.
function inbox(project: string) {
  const root = jobStateRoot(project);
  const sections: Record<string, string[]> = { "W toku": [], "Do przyjęcia": [], "Wymaga decyzji": [], "Padło": [] };
  const ids = existsSync(root) ? readdirSync(root).sort() : [];
  const unreadable = (id: string) => guidance("controller-unknown", { project, id, directory: join(root, id) }).command;
  const runs = ids.filter((id) => existsSync(join(root, id, "run.json"))).flatMap((id) => {
    try { return [loadRun(join(root, id))]; }
    catch { sections["Padło"]!.push(`${id} (nieczytelny run.json): ${unreadable(id)}`); return []; }
  });
  const superseded = new Set(runs.map((run) => run.predecessor));
  for (const run of runs) {
    const taken = acceptance(run);
    if (run.reason === "stopped" || superseded.has(run.id) || successorId(join(root, run.id), run) || taken === "accepted") continue;
    if (taken === "unreadable") {
      sections["Padło"]!.push(`${run.id} (complete, błąd git): ${entry()} status ${JSON.stringify(project)} --id ${run.id}`);
      continue;
    }
    const { controller, action } = jobAction(join(root, run.id), run);
    const section = run.phase === "complete" ? "Do przyjęcia" : run.requiresDecision || run.phase === "triage" || decisionReasons.includes(run.reason ?? "failure") ? "Wymaga decyzji" :
      !terminalPhases.includes(run.phase) && controller !== "stopped" ? "W toku" : "Padło";
    sections[section]!.push(`${run.id} (${run.phase}): ${action.command}`);
  }
  for (const id of ids.filter((id) => !existsSync(join(root, id, "run.json")) && existsSync(join(root, id, "deliberation.json")))) {
    let consultation;
    try { consultation = consultationInbox(join(root, id)); }
    catch { sections["Padło"]!.push(`${id} (nieczytelna konsultacja): ${unreadable(id)}`); continue; }
    if (consultation.reason === "stopped") continue;
    const section = ["consultation-decision", "consultation-ready", "consultation-deliver"].includes(consultation.reason) ? "Wymaga decyzji" :
      consultation.reason === "controller-running" || (consultation.phase !== "blocked" && consultation.reason.startsWith("controller-")) ? "W toku" : "Padło";
    sections[section]!.push(`${id} (konsultacja, ${consultation.phase}): ${consultation.command}`);
  }
  console.log(Object.entries(sections).map(([name, rows]) => `${name}\n${rows.length ? rows.map((row) => `- ${row}`).join("\n") : "- (pusto)"}`).join("\n\n"));
}

// Why resume will never continue this job; prune clears only such jobs (zlecenie 39 runda 1).
function resumeRefusal(directory: string, run: Run): string | undefined {
  if (run.reason === "stopped" || successorId(directory, run)) return "Job zatrzymany lub zastąpiony; użyj status projektu, nie resume.";
  if (run.phase === "triage") return "triage ends this ID; deliver --from requires a new ID and a new brief.";
  if (run.phase === "complete") return "complete";
  if (run.requiresDecision || decisionReasons.includes(run.reason ?? failureReason(run.problem ?? ""))) return nextStep({ ...run, requiresDecision: true }).instruction + "\n" + nextStep({ ...run, requiresDecision: true }).command;
}

function previewRefusal(directory: string, run: Run, why: string): string {
  const revised = guidance("brief-defect", { project: run.project, id: run.id, directory, briefSource: run.briefSource }).command;
  return `resume --preview odmawia: ${why}. Bez nowej zgody wolno raz na job poprawić sam podgląd, gdy oblane są tylko kryteria ekranowe z briefDefect przy zielonych checkach: query lub hash ścieżek, nowe ścieżki i motywy, timeoutMs, waitMs, theme (klucz localStorage motywu). Inna zmiana to nowy job ze zgodą gracza:\n${revised}`;
}

async function resume(directory: string, previewFile?: string) {
  const saved = loadRun(directory);
  const blocker = previewFile ? previewFixBlocker(directory, saved) : undefined;
  if (blocker && "why" in blocker) throw new Error(previewRefusal(directory, saved, blocker.why));
  const refusal = previewFile ? undefined : resumeRefusal(directory, saved);
  if (refusal === "complete") { status(directory); return; }
  if (refusal) throw new Error(refusal);
  if (!saved.resumePhase || saved.resumePhase === "blocked") throw new Error("Missing resumePhase checkpoint in this job; legacy/unknown phases are not reconstructed. Use status.");
  if (!saved.gitBase) throw new Error("Executable resume requires a Git checkpoint.");
  await withLandLock(saved.project, () => {
    const run = loadRun(directory);
    if (["complete", "triage"].includes(run.phase)) throw new Error(`${run.phase} is terminal; use status.`);
    if (!run.resumePhase || run.resumePhase === "blocked") throw new Error("Missing resumePhase checkpoint; use status. No phase reconstruction.");
    if (observedController(run, directory, true) !== "stopped" && !controllerGone(run)) throw new Error("Controller live or ownership unknown; use status, not resume.");
    assertProcessesStopped(directory, run.work?.jobs);
    inspectGit(run.project);
    const brief = assertPacket(directory, run);
    assertWork(directory, run, brief);
    if (run.candidateSha) assertCandidate(run);
    claimSlot(run.project, run.id, run.slot ?? 0);
    if (previewFile) {
      const fix = previewFixBlocker(directory, run);
      if ("why" in fix) throw new Error(previewRefusal(directory, run, fix.why));
      let next: NonNullable<Brief["preview"]>;
      try { next = validatePreview(JSON.parse(readFileSync(previewFile, "utf8"))); }
      catch (error) { throw new Error(previewRefusal(directory, run, `plik ${previewFile} nie jest przepisem podglądu (${error instanceof Error ? error.message : String(error)})`)); }
      let delta: string;
      try { delta = previewOnlyDelta(brief.preview!, next); }
      catch (error) { throw new Error(previewRefusal(directory, run, `poprawka ${error instanceof Error ? error.message : String(error)}`)); }
      run.previewFix = { attempt: run.attempt, from: fix.from, preview: next, delta, briefDefects: fix.defects, at: new Date().toISOString(), evaluated: false };
      writeFileSync(join(directory, "evidence/preview-fix-1.json"), JSON.stringify({ ...run.previewFix, candidate: run.candidateSha, tree: run.candidateTree, approved: brief.preview }, null, 2));
      run.phase = "checks"; run.requiresDecision = undefined; run.verdict = undefined; run.redChecks = undefined;
    }
    archiveEvidence(directory);
    rmSync(join(directory, "failure.json"), { force: true });
    if (run.phase === "blocked") run.phase = run.resumePhase;
    (run.claims ??= []).push({ token: run.token, controller: run.controller, resumedAt: new Date().toISOString() });
    run.token = randomUUID();
    if (run.pane && !run.closed) closePane(run);
    Object.assign(run, createPane(run.project, run.id));
    run.closed = false;
    run.controller = undefined;
    run.controllerStart = undefined;
    delete run.launchFailed;
    run.problem = undefined;
    run.reason = undefined;
    rmSync(join(directory, "controller.claim"), { force: true });
    saveRun(directory, run);
  });
  const run = loadRun(directory);
  try {
    submitController(run.pane!, [process.execPath, launcher, "_run", directory, run.token, "--recover"]);
  } catch (error) {
    const failed = loadRun(directory);
    if (!failed.controller) {
      failed.phase = "blocked";
      failed.reason = "failure";
      failed.launchFailed = true;
      failed.requiresDecision = undefined;
      failed.problem = `Nie udało się uruchomić kontrolera: ${error instanceof Error ? error.message : String(error)}`;
      saveRun(directory, failed);
    }
    throw error;
  }
  console.log(JSON.stringify({ id: run.id, phase: "queued", pane: run.pane, next: `${entry()} status ${JSON.stringify(run.project)} --id ${run.id}` }, null, 2));
}

function releaseUnstartedDelivery(directory: string) {
  const run = loadRun(directory);
  if (run.phase !== "blocked" || !run.retryable || run.modelStarted || observedController(run, directory, Boolean(run.gitBase)) !== "stopped") throw new Error("Outcome already claimed; use status. Uncertain or started work is never replayed.");
  if (run.pane && !run.closed) closePane(run);
  for (const path of ["approved", "evidence", "decision-brief.json", "run.json", "handoff.md", "controller.claim", "execution.claim"]) rmSync(join(directory, path), { recursive: true, force: true });
}

function slotHolder(path: string): SlotHolder | undefined {
  const holder = holderAt(path);
  if (typeof holder !== "object" || typeof holder.job !== "string" || !Number.isSafeInteger(holder.pid)) return;
  return holder;
}

// Queued before the controller PID exists is the start window, not "Controller interrupted" (S-08).
// The slot file is already claimed before preflight; consider holds transition.claim through inspect.
function liveStartSlot(project: string, id: string): boolean {
  const slots = join(jobStateRoot(project), "slots");
  if (!existsSync(slots)) return false;
  for (const name of readdirSync(slots)) {
    if (!/^\d+$/.test(name)) continue;
    const holder = slotHolder(join(slots, name));
    if (!holder || holder.job !== id || holder.host !== hostname()) continue;
    try { if (processAlive(holder.pid)) return true; } catch { /* a dead pid is not a live start */ }
  }
  return false;
}

// A transition.claim still means "preparing" while its owner lives, or while it is inside the start window.
// Older than that, with a dead or missing owner, is the same dead end as an orphaned execution.claim.
function claimStillPreparing(path: string): boolean {
  if (!existsSync(path)) return false;
  const owner = holderAt<{ pid: number; host: string; at: number }>(path);
  if (typeof owner === "object" && owner.host === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    try { if (processAlive(owner.pid)) return true; } catch { /* a dead pid is not an owner */ }
  }
  const stamped = typeof owner === "object" && Number.isFinite(owner.at) ? owner.at : statSync(path).mtimeMs;
  return Date.now() - stamped <= startWindowMs;
}

function preparing(project: string, id: string, live: boolean, directory: string) {
  const status = `${entry()} status ${JSON.stringify(project)} --id ${id}`;
  return {
    id,
    phase: "preflight" as const,
    instruction: live
      ? "Trwa przygotowanie; job jeszcze nie ma kontrolera."
      : "Start przerwany przed zapisem stanu. Usuń katalog joba i ponów deliver.",
    next: live ? status : `rm -rf ${JSON.stringify(directory)}`,
  };
}

// Signal skips launchDelivery's catch (process.exit). Same cleanup, only for this deliver's own unfinished start.
export function releaseInterruptedStart(directory: string): void {
  if (existsSync(join(directory, "run.json"))) return;
  const root = dirname(directory), id = basename(directory), slots = join(root, "slots");
  if (existsSync(slots)) {
    for (const name of readdirSync(slots)) {
      if (!/^\d+$/.test(name)) continue;
      const holder = slotHolder(join(slots, name));
      if (holder?.job === id && holder.pid === process.pid) releaseSlot(root, Number(name), id);
    }
  }
  if (!existsSync(directory) || !existsSync(join(directory, "execution.claim"))) return;
  for (const name of ["approved", "evidence", "decision-brief.json", "mapa.html", "execution.claim", "transition.claim"]) {
    rmSync(join(directory, name), { recursive: true, force: true });
  }
  if (!existsSync(join(directory, "deliberation.json")) && readdirSync(directory).length === 0) rmSync(directory, { recursive: true, force: true });
}

// --from: the successor's first worker learns why the predecessor stopped; with neither a reason, a red check nor an arbiter review nothing changes.
function predecessorNote(directory: string, prior: Run): string | undefined {
  let verdict = prior.redChecks ? ` Its last round had no arbiter: red checks ${prior.redChecks.join(", ")}.` : "";
  if (!verdict) try {
    const evidence = join(directory, "evidence");
    const last = readdirSync(evidence).filter((name) => /^arbiter-\d+(-preview-\d+)?(-catchup-\d+)?\.json$/.test(name)).map((name) => join(evidence, name))
      .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1);
    if (last) {
      const review = JSON.parse(readFileSync(last, "utf8")) as Review;
      verdict = ` Its last arbiter verdict: ${review.verdict}.\n` + review.criteria.filter((criterion) => !criterion.passed).map((criterion) => `- ${criterion.id}: ${criterion.evidence}`).join("\n");
    }
  } catch { /* no readable review: the reason alone still helps */ }
  if (!verdict && !prior.reason && !prior.problem) return;
  return `Predecessor ${prior.id} stopped with reason ${prior.reason ?? "none"}, problem: ${prior.problem ?? "none"}.${verdict}`.slice(0, 2000) + "\n";
}

// Warns, never blocks: F-01 backend-and-deploy-skeleton and F-02 app-shell-and-design-tokens (client-app, 2026-10-21) ran together on package.json, lockfile, ci.yml and README.
// Only files a live job's commits already changed count: client-app outputs are broad directories, so overlapping outputs warned on every pair
// (profile-photos-2) while S-31 anonymous-surveys met S-34's Home tile in src/lib/home/home.ts without a word and paid a 28-minute catch-up round.
// Planned overlap that names one file in both briefs; a directory (existing, or covering the other's path) is not the same file.
export function samePlannedFiles(project: string, own: string[], overlap: string[]): string[] {
  const isDirectory = (path: string) => { try { return lstatSync(join(project, path)).isDirectory(); } catch { return false; } };
  return overlap.filter((path) => own.some((mine) => portable(mine) === portable(path)) && !isDirectory(path));
}
function overlapWarnings(root: string, id: string, project: string, touches: (path: string) => boolean): string[] {
  return readdirSync(root).flatMap((other) => {
    try {
      const run = loadRun(join(root, other));
      if (other === id || terminalPhases.includes(run.phase) || !run.gitBase) return [];
      const shared = jobChanges(project, other, run.targetBranch ?? run.gitBase.baseBranch).filter(touches);
      return shared.length ? [`job ${other} w toku już zmienił te pliki: ${shared.join(", ")}. Poczekaj na lądowanie ${other}; jeśli to niezamierzone: ${entry()} stop ${JSON.stringify(project)} --id ${id}`] : [];
    } catch { return []; }
  });
}

// A slot holder is live while the claiming deliver, resume or `caissa preview` process lives and has not saved the job's run since
// (resume saves it only after Herdr opens the pane; a later PID reuse never pins a finished job), or while its job is not terminal and its controller or a detached group it journaled is not confirmed dead (the resume checks).
function slotHolderLive(root: string) {
  return (holder: SlotHolder) => {
    const directory = join(root, holder.job), saved = join(directory, "run.json");
    if ((!existsSync(saved) || statSync(saved).mtimeMs <= holder.at) && (holder.host !== hostname() || processAlive(holder.pid))) return true;
    if (!existsSync(saved)) return false;
    try {
      const run = loadRun(directory);
      if (terminalPhases.includes(run.phase)) return false;
      if (observedController(run, directory, true) !== "stopped") return true;
      assertProcessesStopped(directory, run.work?.jobs); // SIGKILL skips the controller's stopJob, so setup, checks or a worker may still use the slot.
      return false;
    } catch { return true; }
  };
}
// Claimed before preflight, which already runs setup, checks and preview.reset in this process.
function claimSlot(project: string, job: string, preferred?: number): number {
  const root = jobStateRoot(project);
  // T488 (A): two `deliver` of one ID ran two preflights (two eslint, OOM). The preview holder is a pid-unique name, never a twin.
  const twin = {
    refusal: `Job ${job} już się przygotowuje albo startuje w innym procesie; nic nie powtórzono. Sprawdź: ${entry()} status ${JSON.stringify(project)} --id ${job}`,
    busy: (holder: SlotHolder) => {
      const saved = join(root, job, "run.json");
      return holder.pid !== process.pid && holder.host === hostname() && processAlive(holder.pid) && (!existsSync(saved) || statSync(saved).mtimeMs <= holder.at);
    },
  };
  const slot = acquireSlot(root, job, preferred === undefined ? declaredSlots(project) : 0, slotHolderLive(root), preferred, twin);
  process.env.CAISSA_SLOT = String(slot);
  return slot;
}
async function withSlot<T>(project: string, job: string, action: (slot: number) => Promise<T>): Promise<T> {
  const slot = claimSlot(project, job);
  try { return await action(slot); }
  catch (error) {
    if (!existsSync(join(jobStateRoot(project), job, "run.json"))) releaseSlot(jobStateRoot(project), slot, job);
    throw error;
  }
}

async function launchDelivery(directory: string, job: { project: string; id: string; brief: Brief; briefSource?: string; models: Models; modelWarning?: string; approval: string; trial: boolean; inputs: string; proposal?: ApprovedProposal; predecessor?: Run; slot: number; checkLimits?: Record<number, CheckLimit> }) {
  closeSync(openSync(join(directory, "execution.claim"), "wx"));
  const created: string[] = [];
  let run: Run | undefined, submitted = false;
  try {
    const inspected = inspectGit(job.project, job.id);
    if (inspected.sourceStatus) console.error(`Ostrzeżenie: lokalne zmiany w celu (o lądowaniu decyduje git merge --ff-only):\n${inspected.sourceStatus}`);
    const committedOverlaps = overlapWarnings(dirname(directory), job.id, job.project, (path) => job.brief.outputs.some((output) => covers(output, path)));
    const committedIds = new Set(committedOverlaps.map((warning) => /^job (\S+) w toku /.exec(warning)?.[1]).filter((id): id is string => Boolean(id)));
    // T167 (2026-10-30) stands: a planned overlap of directories never warns here; only the same file named in both briefs does (gracz 2026-12-15).
    // Every planned overlap still reaches the roles through the "Praca równoległa" block in their prompts.
    const plannedOverlaps = scanLiveJobs(dirname(directory), job.id, job.project, job.brief.outputs)
      .map((other) => ({ id: other.id, files: samePlannedFiles(job.project, job.brief.outputs, other.plannedOverlap) }))
      .filter((other) => other.files.length > 0 && !committedIds.has(other.id))
      .map((other) => `job ${other.id} w toku planuje ten sam plik: ${other.files.join(", ")}. Poczekaj na lądowanie ${other.id} lub koordynuj zmiany; jeśli to niezamierzone: ${entry()} stop ${JSON.stringify(job.project)} --id ${job.id}`);
    const overlaps = [...committedOverlaps, ...plannedOverlaps];
    for (const warning of overlaps) console.error(`Ostrzeżenie: ${warning}`);
    const gitBase = job.predecessor?.gitBase ? { ...inspected, baseSha: job.predecessor.adoptedSha ?? job.predecessor.candidateSha ?? job.predecessor.gitBase.baseSha } : inspected;
    const mode = job.brief.delivery?.mode ?? "integrate";
    job.brief = { ...job.brief, delivery: { mode } };
    mkdirSync(join(directory, "approved")); created.push("approved");
    mkdirSync(join(directory, "approved/inputs"));
    mkdirSync(join(directory, "evidence")); created.push("evidence");
    writeFileSync(join(directory, "approved/brief.json"), JSON.stringify(job.brief, null, 2));
    writeFileSync(join(directory, "approved/models.json"), JSON.stringify(job.models, null, 2));
    writeFileSync(join(directory, "approved/approval.txt"), job.approval + "\n");
    if (job.proposal) writeFileSync(join(directory, "approved/proposal.json"), JSON.stringify({ ...job.proposal, sources: job.inputs }, null, 2));
    copyInputs(job.inputs, join(directory, "approved/inputs"), job.brief.inputs);
    run = { version: 1, id: job.id, project: job.project, approval: job.approval, approvedAt: new Date().toISOString(), trial: job.trial, models: job.models, packetDigest: manifest(join(directory, "approved")).digest, inputs: manifest(join(directory, "approved/inputs")), host: hostname(), socket: herdrContext()!.socket, kingPane: callerPane(), token: randomUUID(), phase: "dispatching", attempt: 0, updatedAt: new Date().toISOString() };
    run.gitBase = gitBase;
    if (overlaps.length || job.modelWarning) run.warnings = [...overlaps, ...(job.modelWarning ? [job.modelWarning] : [])];
    if (hasAutoTenXDocs(job.brief)) (run.warnings ??= []).push("Kontroler automatycznie dopisał brakujące kryterium dokumentacji 10x (tenx-docs).");
    if (job.checkLimits) { run.checkLimits = job.checkLimits; (run.warnings ??= []).push(...checkLimitWarnings(job.brief, job.checkLimits)); }
    run.slot = job.slot;
    run.briefSource = job.briefSource ?? join(directory, "decision-brief.json");
    if (!job.briefSource) {
      writeFileSync(run.briefSource, JSON.stringify(job.brief, null, 2));
      created.push("decision-brief.json");
    }
    run.predecessor = job.predecessor?.id;
    if (job.predecessor) run.correction = predecessorNote(join(dirname(directory), job.predecessor.id), job.predecessor);
    run.mode = mode; run.targetBranch = gitBase.baseBranch; run.expectedHead = gitBase.baseSha;
    run.evaluationRevision = 0; run.checkouts = [];
    run.metrics = { startedAt: run.approvedAt, totalMs: 0, rounds: 0, stages: { setupColdMs: 0, setupWarmMs: 0, queenMs: 0, workerMs: 0, checksMs: 0, arbiterMs: 0, catchupMs: 0, landMs: 0 }, usage: [] };
    // A SIGTERM during this sync start stays queued until the loop turns. Yield before run.json so the handler can drop the unfinished claim (the catch never runs: process.exit).
    await new Promise<void>((resolve) => setImmediate(resolve));
    created.push("run.json", "mapa.html"); saveRun(directory, run);
    Object.assign(run, createPane(job.project, run.id)); run.phase = "queued"; saveRun(directory, run);
    submitted = true; // Transport failure after this point is ambiguous, never roll back.
    submitController(run.pane!, [process.execPath, launcher, "_run", directory, run.token]);
    console.log(JSON.stringify({ id: run.id, phase: "queued", pane: run.pane, state: join(directory, "run.json"), map: join(directory, "mapa.html"), resume: `${entry()} resume ${JSON.stringify(job.project)} --id ${run.id}` }, null, 2));
  } catch (error) {
    if (submitted) recordFailure(directory, error, run?.phase ?? "dispatching");
    if (!submitted) {
      if (run?.pane) {
        try { closePane(run); } catch (closeError) { console.error(String(closeError)); }
      }
      for (const path of created) rmSync(join(directory, path), { recursive: true, force: true });
      rmSync(join(directory, "execution.claim"));
      if (!readdirSync(directory).length) rmSync(directory, { recursive: true });
    } else {
      const action = guidance("dispatch-uncertain", { project: job.project, id: job.id, directory });
      console.error(`${action.instruction}\n${action.command}`);
    }
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

export async function deliveryMain(args: string[]) {
  if (args[0] === "_run") {
    if (args.length !== 3 && !(args.length === 4 && args[3] === "--recover")) throw new Error("Internal controller requires directory and identity.");
    noteDirectory(resolve(args[1]!));
    // 2026-10-23 night: pmset sleep=1, omp asserts only during model calls, so the Mac slept between calls (checks) and took Docker and local Supabase down.
    // -w ends the assertion with this controller; no caffeinate, no assertion.
    const caffeinate = process.platform === "darwin" && Bun.which("caffeinate");
    if (caffeinate) Bun.spawn([caffeinate, "-i", "-w", String(process.pid)], { stdio: ["ignore", "ignore", "ignore"] }).unref();
    await execute(realpathSync(args[1]), args[2], args[3] === "--recover");
    return;
  }
  // Flagi należą do podkomendy: `status --go` kończy się błędem z nazwą flagi zamiast być po cichu ignorowanym.
  const flags: Record<string, Record<string, { type: "string" | "boolean" }>> = {
    deliver: { id: { type: "string" }, brief: { type: "string" }, proposal: { type: "string" }, models: { type: "string" }, go: { type: "string" }, trial: { type: "boolean" }, "candidate-only": { type: "boolean" }, from: { type: "string" } },
    status: { id: { type: "string" }, all: { type: "boolean" } },
    resume: { id: { type: "string" }, preview: { type: "string" } },
    stop: { id: { type: "string" } },
    close: { id: { type: "string" } },
    prune: { id: { type: "string" }, "dry-run": { type: "boolean" } },
    preview: { brief: { type: "string" } },
  };
  const known = Object.hasOwn(flags, args[0] ?? "");
  // Each flag exists only in its own subcommand's table; the cast keeps the per-flag types the literal parser used to infer.
  const { values, positionals } = parseArgs({ args: known ? args.slice(1) : args, allowPositionals: true, strict: true, options: known ? flags[args[0]!] : {} }) as { values: {
    id?: string; brief?: string; proposal?: string; models?: string; go?: string; trial?: boolean; "candidate-only"?: boolean; from?: string; "dry-run"?: boolean; all?: boolean; preview?: string;
  }; positionals: string[] };
  const command = known ? args[0]! : positionals[0];
  const [location = process.cwd()] = positionals;
  if (command === "preview" && positionals.length <= 1) {
    const project = realpathSync(resolve(location));
    const brief = values.brief ? validateBrief(JSON.parse(readFileSync(resolve(values.brief), "utf8"))) : undefined;
    const sha = workingSnapshot(project);
    const preview = brief?.preview ?? repoRecipe(project, sha);
    if (!preview) throw new Error(`Brak przepisu podglądu: dodaj ${recipeFile} w korzeniu repo (kształt jak preview w briefie); job weźmie go z HEAD, więc po próbie zrób commit.`);
    const slot = claimSlot(project, previewHolder);
    const trial = await previewTrial(project, preview, brief?.setup, sha).finally(() => releaseSlot(jobStateRoot(project), slot, previewHolder));
    if (trial.failure) removeTemporary(trial.directory);
    if (trial.failure) throw new Error(`Przepis podglądu (${preview.source ?? "brief"}) nie działa: ${trial.failure}`);
    keepTemporary(trial.directory);
    console.log(`Podgląd działa; obejrzyj zrzuty:\n${trial.screens.join("\n")}\nPo obejrzeniu: rm -rf ${JSON.stringify(trial.directory)}`);
    if (sha !== headCommit(project)) console.log("Uwaga: próba szła na working tree bez commita, a job bierze HEAD — zrób commit, gdy zrzuty są dobre.");
    return;
  }
  if (command === "prune" && positionals.length <= 1) { const root = realpathSync(resolve(location));
    const closed = (id: string) => { try { return Boolean(resumeRefusal(join(jobStateRoot(root), id), loadRun(join(jobStateRoot(root), id)))); } catch { return false; } };
    console.log(JSON.stringify(pruneJobs(root, values["dry-run"] === true, closed, values.id), null, 2)); return; }
  if (command === "status" && positionals.length <= 1 && !values.id) {
    // --all: every repository the global ledger knows, so a repo appears after its first finished job.
    const repos = values.all ? [...new Set(readEntries(join(caissaHome(), "ksiega.jsonl")).map((entry) => entry.repo))].filter((repo) => existsSync(repo)) : [realpathSync(resolve(location))];
    for (const repo of repos) { if (values.all) console.log(`# ${repo}\n`); inbox(repo); }
    return;
  }
  if (positionals.length > 1 || !values.id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.id)) throw new Error("Use deliver|status|resume|stop|close [project] --id stable-outcome-id.");
  const project = realpathSync(resolve(location));
  const directory = join(jobStateRoot(project), values.id);
  noteDirectory(directory);
  if (command === "stop") {
    const { spared } = await stopJob(directory);
    // After stop the job is blocked with its pane closed: the player rarely resumes or closes it, so stop removes a killed controller's check directory.
    // Raw read like stopJob: stop works on any saved run, and loadRun's validation would refuse a partial one after stop already succeeded.
    if (existsSync(join(directory, "run.json"))) {
      const run = JSON.parse(readFileSync(join(directory, "run.json"), "utf8")) as Run;
      if (run.checkTemporary) { dropCheckTemporary(run, directory); saveRun(directory, run); }
    }
    console.log("zatrzymane przez gracza; gałęzie i worktree zachowane.");
    if (spared) console.log(spared);
    return;
  }
  if (command === "status" && !existsSync(join(directory, "run.json")) && !existsSync(join(directory, "deliberation.json"))) {
    const slotLive = liveStartSlot(project, values.id);
    const transitionClaim = join(directory, "transition.claim");
    const preparingNow = slotLive || existsSync(transitionClaim) || existsSync(join(directory, "execution.claim"));
    if (preparingNow) {
      const live = slotLive || claimStillPreparing(transitionClaim);
      console.log(JSON.stringify(preparing(project, values.id, live, directory), null, 2));
      if (!live) process.exitCode = 1;
      return;
    }
    throw new Error(`Nie ma takiego joba: ${values.id}.\nbun ${JSON.stringify(launcher)} status ${JSON.stringify(project)}`);
  }
  if (command === "status") {
    try {
      if (!existsSync(join(directory, "run.json"))) await discussionStatus(directory, project, command);
      else status(directory);
    } catch (error) {
      const failure = readFailure(directory);
      if (!failure) throw error;
      const action = guidance("state-invalid", { project, id: values.id, directory });
      console.log(JSON.stringify({ id: values.id, failure, problem: String(error), instruction: action.instruction, next: `cat ${JSON.stringify(join(directory, "failure.json"))}` }, null, 2));
      process.exitCode = 1;
    }
    return;
  }
  if (["resume", "close"].includes(command) && !existsSync(join(directory, "run.json")) && existsSync(join(directory, "deliberation.json"))) {
    await discussionStatus(directory, project, command); return;
  }
  if (command === "resume") { await resume(directory, values.preview && resolve(values.preview)); return; }
  if (command === "close") {
    await transition(directory, async () => {
      const run = loadRun(directory);
      if (!terminalPhases.includes(run.phase)) throw new Error("Only a terminal run can be closed.");
      // The wake precedes worktree cleanup (~30 s), so the woken king closed while the controller was still the foreground and was refused;
      // seconds later the controller closed its own pane (client-app 2026-10-22/23: day-off-requests-within-limit-revised, day-off-conflict-resolution-revised, shift-handover-and-swaps-revised).
      if (run.phase === "complete" && !run.closed && observedController(run, directory) === "running") {
        console.log("Kontroler jeszcze sprząta i sam zamknie ten panel; nic nie trzeba robić."); return;
      }
      dropCheckTemporary(run, directory);
      closePane(run);
      saveRun(directory, run); console.log("Closed the completed run's shell pane.");
    });
    return;
  }
  if (command !== "deliver" || !values.models || !values.go?.trim() || Number(Boolean(values.brief)) + Number(Boolean(values.proposal)) !== 1) throw new Error("deliver requires --id, --models, --go and exactly one of --brief or --proposal DIGEST.");
  if (values.brief && !values.from) throw new Error("Odmowa: samo zlecenie nie jest zgodą. Najpierw konsultacja: `caissa consider [projekt] --id ID --intent TEKST --models PLIK`, potem `caissa deliver --proposal DIGEST --go OPIS` po „go” gracza. `--brief` działa tylko ze `--from STARY_ID`.");
  if (!herdrContext()) throw new Error("deliver requires the current Herdr context: old Herdr (HERDR_ENV=1 + HERDR_SOCKET_PATH) or Herdr app (HC_TERMINAL_ID + HC_TERMINAL_SOCKET); in a Herdr app terminal run without HERDR_* overrides.");
  if (values.go === askPlayer) throw new Error("--go to słowa zgody gracza: zapytaj go i wpisz jego odpowiedź zamiast podpowiedzi.");
  if (values.from && (values.proposal || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.from) || values.from === values.id)) throw new Error("--from requires a distinct new ID and a new --brief.");
  if (values.proposal) {
    await transition(directory, async () => {
      if (existsSync(join(directory, "run.json"))) releaseUnstartedDelivery(directory);
      if (existsSync(join(directory, "execution.claim"))) throw new Error("Outcome already claimed for execution. Use resume/status; no assignment was repeated.");
      const proposed = readyProposal(directory, project, values.proposal!);
      const trial = proposed.trial || values.trial === true;
      const { models, warning } = withLightRoles(validateModels(JSON.parse(readFileSync(resolve(values.models!), "utf8")), trial));
      if (values["candidate-only"]) proposed.brief = { ...proposed.brief, delivery: { mode: "candidate-only" } };
      assertMapsDelivery(proposed.brief);
      proposed.brief = withRecipe(project, proposed.brief);
      await withSlot(project, values.id!, async (slot) => {
        const checkLimits = await preflight(models, proposed.brief, project);
        readyProposal(directory, project, values.proposal!); // Recheck source freshness after native preflight.
        await launchDelivery(directory, { project, id: values.id!, brief: proposed.brief, models, modelWarning: warning, approval: values.go!, trial, inputs: proposed.inputs, proposal: proposed.approval, slot, checkLimits });
      });
    });
    return;
  }
  if (existsSync(directory)) throw new Error("Outcome ID already exists. Use resume/status or approve its current --proposal; the assignment was not repeated.");
  let brief = withRecipe(project, requireProof(validateBrief(JSON.parse(readFileSync(resolve(values.brief!), "utf8")))));
  if (values["candidate-only"]) brief.delivery = { mode: "candidate-only" };
  assertMapsDelivery(brief);
  const priorDirectory = join(jobStateRoot(project), values.from!);
  const predecessor = loadRun(priorDirectory);
  if (predecessor.project !== project) throw new Error("--from requires a predecessor in the same project.");
  if (observedController(predecessor, priorDirectory, true) === "running") throw new Error("Predecessor controller is still running.");
  const { models, warning } = withLightRoles(validateModels(JSON.parse(readFileSync(resolve(values.models), "utf8")), values.trial === true));
  const adopted = predecessor.adoptedSha ?? predecessor.candidateSha;
  const inputCheckout = adopted ? createCheckout(project, adopted) : undefined;
  try {
    const inputRoot = inputCheckout ?? project;
    const archived = archivedInputs(inputRoot, brief);
    for (const line of archived.warnings) console.error(line);
    brief = archived.brief;
    await withSlot(project, values.id, async (slot) => {
      const checkLimits = await preflight(models, brief, project);
      mkdirSync(dirname(directory), { recursive: true });
      mkdirSync(directory);
      await launchDelivery(directory, { project, id: values.id!, brief, briefSource: resolve(values.brief!), models, modelWarning: warning, approval: values.go!, trial: values.trial === true, inputs: inputRoot, predecessor, slot, checkLimits });
    });
  } finally {
    if (inputCheckout) removeCheckout(inputCheckout);
  }
}
