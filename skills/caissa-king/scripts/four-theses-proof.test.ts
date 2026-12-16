import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launcher } from "./shared.ts";
import type { Brief, Run } from "./outcome.ts";
import type { WorkPlan } from "./work.ts";
import { jobStateRoot, removeCheckout } from "./workspace.ts";
import { mapsHits } from "./maps.ts";
import { freshProposal, proposalFor, setBrief } from "./test-proposal.ts";

const roots: string[] = [];
const workspaces: string[] = [];
const tenXCorePath = () => join(process.env.HOME!, ".claude/skills/10x-goal-implement/references/implementation-discipline.md");

afterEach(() => {
  for (const path of workspaces.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  rmSync(tenXCorePath(), { force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["/usr/bin/git", "-C", cwd, "-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString() || result.stdout.toString()}`);
  return result.stdout.toString().trim();
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-four-theses-")));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  symlinkSync("/bin/ps", join(bin, "ps"));

  const project = join(root, "project");
  mkdirSync(project);
  const brief: Brief = {
    goal: "Summarize",
    context: "Keep facts",
    constraints: [],
    inputs: ["source.md"],
    outputs: ["summary.md"],
    acceptance: [{ id: "facts", requirement: "Keep facts", files: ["summary.md"] }],
    checks: [],
    timeouts: { agentMs: 5000 },
  };
  const plan: WorkPlan = {
    rationale: "One output",
    tasks: [{ id: "author", instructions: "Write summary", dependsOn: [], outputs: ["summary.md"] }],
  };
  writeFileSync(join(root, "brief.json"), JSON.stringify(brief));
  writeFileSync(join(root, "models.json"), JSON.stringify({
    queen: { client: "omp", model: "openai-codex/gpt-6-luna" },
    worker: { client: "omp", model: "openai-codex/gpt-6-luna" },
    arbiter: { client: "claude", model: "haiku" },
  }));
  writeFileSync(join(root, "plan.json"), JSON.stringify(plan));
  writeFileSync(join(project, "source.md"), "original facts\n");
  git(project, "init", "-b", "main");
  git(project, "add", "source.md");
  git(project, "commit", "-m", "base");

  const state = join(jobStateRoot(project), "job");
  const stub = `#!${process.execPath}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }, { selector: "anthropic/claude-haiku-5-5" }] }));
  process.exit(0);
}
if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}

const nativeSchema = args.includes("--json-schema") ? JSON.parse(args[args.indexOf("--json-schema") + 1]) : undefined;
const promptArg = args.includes("--no-tools") ? await Bun.stdin.text() : args.at(-1);
const label = args.includes("--no-tools")
  ? "queen"
  : promptArg?.startsWith("@")
    ? basename(promptArg.slice(1))
    : nativeSchema?.properties?.tasks
      ? "queen"
      : promptArg?.includes("Your assignment:")
        ? "worker"
        : "arbiter";

if (label.startsWith("queen")) {
  const plan = JSON.parse(readFileSync(process.env.STUB_PLAN, "utf8"));
  console.log(JSON.stringify(nativeSchema ? { type: "result", subtype: "success", session_id: "stub", structured_output: plan } : plan));
  process.exit(0);
}

if (label.startsWith("maps")) {
  const mapPath = "context/map/repo-map.md";
  const prev = existsSync(mapPath) ? readFileSync(mapPath, "utf8") : "";
  writeFileSync(mapPath, prev + "\\n- updated by pawn\\n");
  for (const argv of [["add", "-A"], ["-c", "user.name=Pion", "-c", "user.email=pion@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "maps: update from worker notes"]]) {
    const res = Bun.spawnSync(["/usr/bin/git", ...argv]);
    if (res.exitCode) throw new Error(res.stderr.toString());
  }
  console.log(JSON.stringify({ status: "ready", report: "Zaktualizowano repo-map" }));
  process.exit(0);
}

if (label.startsWith("worker")) {
  if (process.env.STUB_MAP_REMINDER_DUMP && process.env.CAISSA_MAP_REMINDER) {
    writeFileSync(process.env.STUB_MAP_REMINDER_DUMP, process.env.CAISSA_MAP_REMINDER);
  }
  const plan = JSON.parse(readFileSync(process.env.STUB_PLAN, "utf8"));
  const taskId = process.cwd().split("/").at(-1);
  const task = plan.tasks.find((t) => t.id === taskId) ?? plan.tasks[0];
  for (const output of task.outputs) {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, "updated by " + task.id + "\\n");
  }
  for (const argv of [["add", "--", ...task.outputs], ["-c", "user.name=Worker", "-c", "user.email=worker@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", task.id + ": write outputs"]]) {
    const res = Bun.spawnSync(["/usr/bin/git", ...argv]);
    if (res.exitCode) throw new Error(res.stderr.toString());
  }
  if (process.env.STUB_UNTRACKED_SOURCE) {
    const extra = process.env.STUB_UNTRACKED_SOURCE;
    mkdirSync(dirname(extra), { recursive: true });
    writeFileSync(extra, "export const leftover = 1;\\n");
  }
  const notes = process.env.STUB_WORKER_NOTES ? JSON.parse(process.env.STUB_WORKER_NOTES) : undefined;
  const configIdx = args.lastIndexOf("--config");
  const configPath = configIdx >= 0 ? args[configIdx + 1] : undefined;
  if (process.env.CAISSA_REPORT_OUTCOME_PATH && configPath && existsSync(configPath)) {
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    const extPath = (cfg.extensions ?? []).find((p) => typeof p === "string" && p.endsWith("omp-report-tools.ts"));
    if (extPath && existsSync(extPath)) {
      const mod = await import(extPath);
      const tools = new Map();
      mod.default({ registerTool: (tool) => tools.set(tool.name, tool), on: () => {} });
      const readyTool = tools.get("oddaj_gotowe");
      if (readyTool) {
        const params = {
          report: "Completed assigned outputs cleanly.",
          realRun: { status: "tak", details: "Uruchomiono weryfikację stub." },
          selfCheck: ["Sprawdź zmienione pliki."],
          ...(notes ? { mapOrLessonNotes: notes } : {}),
        };
        const res = readyTool.execute("call-1", params);
        if (res?.isError) throw new Error("oddaj_gotowe failed: " + JSON.stringify(res));
        process.exit(0);
      }
    }
  }
  const outcome = {
    status: "ready",
    report: "Completed assigned outputs cleanly.",
    reason: null,
    realRun: { status: "tak", details: "Uruchomiono weryfikację stub." },
    selfCheck: ["Sprawdź zmienione pliki."],
    ...(notes ? { mapOrLessonNotes: notes } : {}),
  };
  console.log(JSON.stringify(args.includes("--json-schema") ? { structured_output: outcome } : outcome));
  process.exit(0);
}

const instructions = promptArg.startsWith("@") ? readFileSync(promptArg.slice(1), "utf8") : promptArg;
const schema = JSON.parse(args.includes("--json-schema") ? args[args.indexOf("--json-schema") + 1] : instructions.split("this schema:\\n")[1].split("\\n")[0]);
const criteria = schema.properties.criteria.items.properties.id.enum.map((id) => ({ id, passed: true, evidence: "verified ok" }));
const review = { candidate: schema.properties.candidate.enum[0], verdict: "PASS", criteria };
console.log(JSON.stringify(args.includes("--json-schema") ? { structured_output: review } : review));
`;
  for (const client of ["omp", "claude"]) {
    writeFileSync(join(bin, client), stub);
    chmodSync(join(bin, client), 0o755);
  }
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "agent") process.exit(0);
if (args[0] === "pane" && args[1] === "run") process.exit(0);
const pane = { pane_id: "owned-pane", terminal_id: "owned-terminal", tab_id: "king-tab", workspace_id: "workspace" };
console.log(JSON.stringify({ result: { panes: [pane], pane, process_info: { shell_pid: 100, foreground_process_group_id: 100 } } }));
`);
  chmodSync(join(bin, "herdr"), 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: bin,
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: join(root, "socket"),
    STUB_PROJECT: project,
    STUB_STATE: state,
    STUB_PLAN: join(root, "plan.json"),
    HERDR_PANE_ID: "king-pane",
  };
  const launch = ["deliver", project, "--id", "job", "--proposal", proposalFor(project, state, brief), "--models", join(root, "models.json"), "--go", "approved proof scenario"];
  return { root, project, state, env, launch, brief, plan };
}

async function cli(args: string[], env: NodeJS.ProcessEnv) {
  if (args[0] === "deliver") args = freshProposal(args);
  const child = Bun.spawn([process.execPath, launcher, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

async function execute(f: { launch: string[]; env: NodeJS.ProcessEnv; state: string }) {
  const dispatched = await cli(f.launch, f.env);
  expect(dispatched.exit, dispatched.stderr).toBe(0);
  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  for (const path of [run.git?.path, ...run.work?.jobs.map((job) => job.workspace) ?? [], ...run.checkouts ?? []]) {
    if (path) workspaces.push(path);
  }
  return cli(["_run", f.state, run.token], f.env);
}

function installTenXCore() {
  mkdirSync(dirname(tenXCorePath()), { recursive: true });
  writeFileSync(tenXCorePath(), "# Implementation discipline\nKeep changes minimal and verified.\n");
}

function extractLessonsSection(markdown: string): string {
  const startHeading = "## Lekcje projektu (context/foundation/lessons.md)";
  const start = markdown.indexOf(startHeading);
  if (start < 0) return "";
  const rest = markdown.slice(start + startHeading.length);
  const endMarkers = ["\n\n## Progress\n", "\n\n## Kierunek projektu", "\n\nApproved outcome"];
  let end = rest.length;
  for (const marker of endMarkers) {
    const idx = rest.indexOf(marker);
    if (idx >= 0 && idx < end) end = idx;
  }
  return rest.slice(0, end).trim();
}

test("T1: project direction reaches queen, worker, and arbiter prompts; oversized input gets line-numbered outline in queen prompt", async () => {
  const f = fixture();
  mkdirSync(join(f.project, "context/foundation"), { recursive: true });
  writeFileSync(join(f.project, "vision.md"), "# Wizja\nMinimalny czas gracza i bezstratne konteksty.\n");
  writeFileSync(join(f.project, "context/foundation/roadmap.md"), [
    "# Roadmap",
    "",
    "## M1 — Done milestone",
    "- **Status:** done",
    "- [x] Stary zamknięty slice",
    "",
    "## M2 — Aktywny etap (in progress)",
    "- **Status:** in progress",
    "- [ ] Dostarczyć kontekst kierunku wszystkim rolom",
    "",
  ].join("\n"));
  writeFileSync(join(f.project, "context/foundation/caissa-state.md"), [
    "# Stan projektu",
    "",
    "## Decyzje",
    "| Data | Decyzja |",
    "|---|---|",
    "| 2026-11-10 | T1: zawsze wyciąg kierunku w promptach ról |",
    "",
    "## Następny ruch",
    "Wdrożyć cztery tezy.",
    "",
  ].join("\n"));

  const filler = "Szczegółowy opis wymagań oraz przykładowych przypadków użycia systemu. ".repeat(350);
  const oversizedDoc = [
    "# Duża specyfikacja",
    "",
    "## Sekcja pierwsza: Kontrakt wejścia",
    filler,
    "",
    "## Sekcja druga: Algorytm przetwarzania",
    filler,
    "",
    "### Podsekcja: Obsługa błędów",
    filler,
    "",
  ].join("\n");
  expect(Buffer.byteLength(oversizedDoc, "utf8")).toBeGreaterThan(48 * 1024);
  writeFileSync(join(f.project, "spec-big.md"), oversizedDoc);

  git(f.project, "add", "vision.md", "context/foundation/roadmap.md", "context/foundation/caissa-state.md", "spec-big.md");
  git(f.project, "commit", "-m", "add direction and oversized spec");

  f.brief.inputs = ["source.md", "spec-big.md"];
  setBrief(f, f.brief);

  const done = await execute(f);
  expect(done.exit, done.stderr).toBe(0);

  const queenPrompt = readFileSync(join(f.state, "evidence/queen-0.prompt.md"), "utf8");
  const workerPrompt = readFileSync(join(f.state, "evidence/worker-0-author.prompt.md"), "utf8");
  const arbiterPrompt = readFileSync(join(f.state, "evidence/arbiter-0.prompt.md"), "utf8");

  for (const [role, prompt] of [["queen", queenPrompt], ["worker", workerPrompt], ["arbiter", arbiterPrompt]] as const) {
    expect(prompt, `${role} missing direction header`).toContain("## Kierunek projektu");
    expect(prompt, `${role} missing vision`).toContain("Minimalny czas gracza i bezstratne konteksty.");
    expect(prompt, `${role} missing active roadmap milestone`).toContain("M2 — Aktywny etap (in progress)");
    expect(prompt, `${role} should focus on active milestone, not done one`).not.toContain("Stary zamknięty slice");
    expect(prompt, `${role} missing caissa-state decisions`).toContain("T1: zawsze wyciąg kierunku w promptach ról");
  }

  expect(queenPrompt).toContain("- spec-big.md:");
  expect(queenPrompt).toMatch(/L1 # Duża specyfikacja/);
  expect(queenPrompt).toMatch(/L\d+ ## Sekcja pierwsza: Kontrakt wejścia/);
  expect(queenPrompt).toMatch(/L\d+ ## Sekcja druga: Algorytm przetwarzania/);
  expect(queenPrompt).toMatch(/L\d+ ### Podsekcja: Obsługa błędów/);
}, 120000);

test("T2: parallel awareness surfaces sibling tasks, overlapping live job planned outputs, and dirty target; solo clean job stays silent", async () => {
  // Multi-task + overlapping live job + dirty target checkout
  const busy = fixture();
  busy.brief.outputs = ["summary.md", "sibling.md"];
  busy.brief.acceptance.push({ id: "sibling-facts", requirement: "Keep sibling facts", files: ["sibling.md"] });
  busy.plan.tasks.push({ id: "sibling", instructions: "Write sibling report.", dependsOn: [], outputs: ["sibling.md"] });
  setBrief(busy, busy.brief);
  writeFileSync(join(busy.root, "plan.json"), JSON.stringify(busy.plan));

  // Seed another live job in the same state root with overlapping planned outputs (no commits yet)
  const otherDir = join(jobStateRoot(busy.project), "live-other");
  mkdirSync(join(otherDir, "approved"), { recursive: true });
  writeFileSync(join(otherDir, "run.json"), JSON.stringify({ version: 1, id: "live-other", phase: "worker" }));
  writeFileSync(join(otherDir, "approved/brief.json"), JSON.stringify({ goal: "Parallel refactor of summary", outputs: ["summary.md"] }));

  // Make target checkout dirty with an uncommitted file
  writeFileSync(join(busy.project, "local-wip.txt"), "uncommitted player edit\n");

  const busyDone = await execute(busy);
  expect(busyDone.exit, busyDone.stderr).toBe(0);

  const busyRun: Run = JSON.parse(readFileSync(join(busy.state, "run.json"), "utf8"));
  expect(busyRun.warnings?.some((w) => w.includes("job live-other w toku planuje ten sam plik: summary.md"))).toBe(true);

  const workerPrompt = readFileSync(join(busy.state, "evidence/worker-0-author.prompt.md"), "utf8");
  expect(workerPrompt).toContain("## Praca równoległa");
  expect(workerPrompt).toContain("sibling (outputs: sibling.md)");
  expect(workerPrompt).toContain("live-other");
  expect(workerPrompt).toContain("KOLIZJA planowanych outputs: summary.md");
  expect(workerPrompt).toContain("Lokalne niecommitowane zmiany w katalogu celu:");
  expect(workerPrompt).toContain("local-wip.txt");

  // Solo clean job -> zero parallel awareness noise
  const solo = fixture();
  const soloDone = await execute(solo);
  expect(soloDone.exit, soloDone.stderr).toBe(0);

  const soloQueen = readFileSync(join(solo.state, "evidence/queen-0.prompt.md"), "utf8");
  const soloWorker = readFileSync(join(solo.state, "evidence/worker-0-author.prompt.md"), "utf8");
  expect(soloQueen).not.toContain("## Praca równoległa");
  expect(soloWorker).not.toContain("## Praca równoległa");
}, 120000);

test("T3a & T3b: 10x job with 450-word lessons.md and omitted docs criterion succeeds with bounded relevant lessons, auto tenx-docs, and handoff warnings", async () => {
  installTenXCore();
  const f = fixture();
  mkdirSync(join(f.project, "context/changes/demo"), { recursive: true });
  mkdirSync(join(f.project, "context/foundation"), { recursive: true });
  writeFileSync(join(f.project, "context/changes/demo/plan.md"), "# Plan\n## Progress\n- [ ] Write summary\n");

  const matchingLesson = "## Lesson: Summary preservation\nWhen updating summary.md during Summarize tasks, always verify every source.md fact stays verbatim and never fabricate numbers.";
  const unrelatedBlock = (n: number) =>
    `## Lesson ${n}: Unrelated Kubernetes billing shader\n` +
    Array.from({ length: 42 }, (_, i) => `unrelatedword${n}_${i}`).join(" ") + ".";
  const lessonsContent = [
    ...Array.from({ length: 10 }, (_, i) => unrelatedBlock(i + 1)),
    matchingLesson,
  ].join("\n\n") + "\n";
  const totalWords = lessonsContent.trim().split(/\s+/).length;
  expect(totalWords).toBeGreaterThanOrEqual(450);
  writeFileSync(join(f.project, "context/foundation/lessons.md"), lessonsContent);

  git(f.project, "add", "context");
  git(f.project, "commit", "-m", "add 10x plan and 450-word lessons");

  // 10x brief omitting docs criterion completely
  f.brief.inputs = ["source.md", "context/changes/demo/plan.md"];
  f.brief.acceptance = [{ id: "facts", requirement: "Keep facts", files: ["summary.md"] }];
  setBrief(f, f.brief);

  const done = await execute(f);
  expect(done.exit, done.stderr).toBe(0);

  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(run.phase).toBe("complete");

  // Auto-appended tenx-docs criterion in approved brief + warning
  const approvedBrief: Brief = JSON.parse(readFileSync(join(f.state, "approved/brief.json"), "utf8"));
  expect(approvedBrief.acceptance.some((c) => c.id === "tenx-docs-auto")).toBe(true);

  // Worker prompt has 10x core + matching lesson within <= 300 words
  const workerPrompt = readFileSync(join(f.state, "evidence/worker-0-author.prompt.md"), "utf8");
  expect(workerPrompt).toContain("## Rdzeń 10x");
  expect(workerPrompt).toContain("## Lekcje projektu (context/foundation/lessons.md)");
  const lessonsBody = extractLessonsSection(workerPrompt);
  const selectedWords = lessonsBody.split(/\s+/).filter(Boolean).length;
  expect(lessonsBody).toContain("Summary preservation");
  expect(lessonsBody).toContain("always verify every source.md fact stays verbatim");
  expect(selectedWords).toBeLessThanOrEqual(300);

  // Handoff shows both non-blocking warnings
  const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
  expect(handoff).toContain(`context/foundation/lessons.md ma ${totalWords} słów (budżet promptu: 300)`);
  expect(handoff).toContain("Kontroler automatycznie dopisał brakujące kryterium dokumentacji 10x (tenx-docs).");
}, 120000);

test("T3c & T3d: non-10x job injects lessons.md; untracked source file removed by cleanup adds non-blocking warning in handoff", async () => {
  const f = fixture();
  mkdirSync(join(f.project, "context/foundation"), { recursive: true });
  writeFileSync(join(f.project, "context/foundation/lessons.md"), "## Lesson: Always check edge cases\nNever swallow parse errors.\n");
  git(f.project, "add", "context/foundation/lessons.md");
  git(f.project, "commit", "-m", "add project lessons");

  const done = await execute({
    ...f,
    env: { ...f.env, STUB_UNTRACKED_SOURCE: "extra-helper.ts" },
  });
  expect(done.exit, done.stderr).toBe(0);

  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(run.phase).toBe("complete");

  const workerPrompt = readFileSync(join(f.state, "evidence/worker-0-author.prompt.md"), "utf8");
  expect(workerPrompt).not.toContain("## Rdzeń 10x");
  expect(workerPrompt).toContain("## Lekcje projektu (context/foundation/lessons.md)");
  expect(workerPrompt).toContain("Never swallow parse errors.");

  const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
  expect(handoff).toContain("Kontroler usunął nieśledzone pliki źródłowe spoza outputs");
  expect(handoff).toContain("extra-helper.ts");
}, 120000);

test("T4: mapOrLessonNotes triggers maps pawn even when mapsHits is empty and surfaces candidates in handoff; routine PASS emits zero noise", async () => {
  const f = fixture();
  mkdirSync(join(f.project, "src/api"), { recursive: true });
  mkdirSync(join(f.project, "context/map"), { recursive: true });
  writeFileSync(join(f.project, "src/api/client.ts"), "export const apiVersion = 1;\n");
  // repo-map.md intentionally does NOT mention src/api or src/api/client.ts in prose,
  // while capabilities.tsv covers src/api -> so mapsHits() on src/api/client.ts is empty!
  writeFileSync(join(f.project, "context/map/repo-map.md"), [
    "---",
    "artifact: repo-map",
    "---",
    "## Teren",
    "",
    "| Możliwość | Co robi | Zmiana | Poprawki | Trend |",
    "|---|---|---|---|---|",
    "| api | komunikacja zewnętrzna | L (0) | L | constant |",
    "| sources | dane źródłowe | L (0) | L | constant |",
    "",
  ].join("\n"));
  writeFileSync(join(f.project, "context/map/capabilities.tsv"), "src/api\tapi\nsource.md\tsources\n");
  git(f.project, "add", "src/api/client.ts", "context/map");
  git(f.project, "commit", "-m", "mapy: mapa startowa");
  const mapsBase = git(f.project, "rev-parse", "HEAD");

  f.brief.outputs = ["src/api/client.ts"];
  f.brief.checks = [{ name: "verify-api", argv: [process.execPath, "-e", "process.exit(0)"] }];
  f.brief.acceptance = [{ id: "api-update", requirement: "Update api client", checks: ["verify-api"], files: ["src/api/client.ts"] }];
  f.plan.tasks = [{ id: "author", instructions: "Update src/api/client.ts", dependsOn: [], outputs: ["src/api/client.ts"] }];
  setBrief(f, f.brief);
  writeFileSync(join(f.root, "plan.json"), JSON.stringify(f.plan));

  const note = "Kontrakt API: endpoint /v2 wymaga nagłówka X-Trace-Id";
  const reminderDump = join(f.root, "map-reminder.json");

  const done = await execute({
    ...f,
    env: {
      ...f.env,
      STUB_WORKER_NOTES: JSON.stringify([note]),
      STUB_MAP_REMINDER_DUMP: reminderDump,
    },
  });
  expect(done.exit, done.stderr).toBe(0);

  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(run.phase).toBe("complete");

  // Confirm mapsHits alone would have been empty (pawn ran strictly because of mapOrLessonNotes!)
  expect(mapsHits(f.project, mapsBase, run.candidateSha!)).toEqual([]);

  // Worker received CAISSA_MAP_REMINDER env with outputs + capabilities
  expect(existsSync(reminderDump)).toBe(true);
  const reminderPayload = JSON.parse(readFileSync(reminderDump, "utf8"));
  expect(reminderPayload.outputs).toEqual(["src/api/client.ts"]);
  expect(reminderPayload.capabilities).toContain("src/api");

  // Pawn WAS triggered and received worker notes
  const mapsPromptPath = join(f.state, "evidence/maps-0.prompt.md");
  expect(existsSync(mapsPromptPath)).toBe(true);
  const mapsPrompt = readFileSync(mapsPromptPath, "utf8");
  expect(mapsPrompt).toContain("Kontekst od workerów");
  expect(mapsPrompt).toContain(note);

  // Handoff contains candidates section with the exact note and hygiene filter
  const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
  expect(handoff).toContain("## Kandydaci do zasad i map (lessons.md / AGENTS.md)");
  expect(handoff).toContain(note);
  expect(handoff).toContain("Filtr przed zapisem (10x-lesson): czy zdanie będzie prawdziwe za miesiąc bez SHA i czy brak tej zasady kosztował realny czas?");

  // Clean routine PASS job (attempt 0, no outOfScope, no mapOrLessonNotes, no oversized lessons.md) -> zero noise
  const clean = fixture();
  const cleanDone = await execute(clean);
  expect(cleanDone.exit, cleanDone.stderr).toBe(0);
  const cleanHandoff = readFileSync(join(clean.state, "handoff.md"), "utf8");
  expect(cleanHandoff).not.toContain("## Kandydaci do zasad i map");
}, 120000);
