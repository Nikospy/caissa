import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { launcher } from "./shared.ts";
import { covers } from "./shared.ts";
import type { Run } from "./outcome.ts";
import { removeCheckout } from "./workspace.ts";
import { freshProposal, proposalFor, setBrief } from "./test-proposal.ts";

const roots: string[] = [], workspaces: string[] = [];
const smokeEntry = process.argv.includes("--smoke");

function cleanup() {
  for (const path of workspaces.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}
if (!smokeEntry) afterEach(cleanup);

function git(project: string, ...args: string[]) {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString() || args.join(" "));
  return result.stdout.toString().trim();
}
function gitOk(project: string, ...args: string[]) {
  return Bun.spawnSync(["/usr/bin/git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" }).exitCode === 0;
}
function hasRef(project: string, ref: string) {
  return gitOk(project, "rev-parse", "--verify", "--quiet", ref);
}
function isAncestor(project: string, ancestor: string, descendant: string) {
  return gitOk(project, "merge-base", "--is-ancestor", ancestor, descendant);
}
function names(project: string, from: string, to: string) {
  return git(project, "diff", "--name-only", "--no-renames", `${from}..${to}`).split("\n").filter(Boolean).sort();
}
function treeHas(project: string, sha: string, path: string) {
  return gitOk(project, "cat-file", "-e", `${sha}:${path}`);
}
function recordedArgs(root: string): string[][] {
  const log = join(root, "bin/git-args.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}
function expectSafeArgs(root: string) {
  for (const args of recordedArgs(root)) {
    expect(args, args.join(" ")).not.toContain("--force");
    expect(args, args.join(" ")).not.toContain("--force-with-lease");
    expect(args, args.join(" ")).not.toContain("rebase");
    expect(args, args.join(" ")).not.toContain("stash");
    expect(args, args.join(" ")).not.toContain("push");
    if (args.includes("reset")) expect(args, args.join(" ")).not.toContain("--hard");
  }
}
function merged(root: string, sha: string) {
  return recordedArgs(root).some((args) => args.includes("merge") && args.includes("--no-edit") && args.includes(sha));
}
function evidenceNames(state: string) {
  const directory = join(state, "evidence");
  return existsSync(directory) ? readdirSync(directory) : [];
}
function readEvidence(state: string, name: string) {
  return readFileSync(join(state, "evidence", name), "utf8");
}
function arbiterCalls(f: Fixture) {
  return readFileSync(join(f.root, "bin/model-calls.jsonl"), "utf8").split("\n").filter((line) => line.includes("verdict")).length;
}
function track(run: Run) {
  if (run.git?.path) workspaces.push(run.git.path);
  for (const path of run.checkouts ?? []) workspaces.push(path);
  for (const job of run.work?.jobs ?? []) if (job.workspace) workspaces.push(job.workspace);
}
function job(run: Run, id: string, attempt = 0) {
  const found = run.work?.jobs.find((entry) => entry.id === id && entry.attempt === attempt);
  if (!found) throw new Error(`Missing job ${id} attempt ${attempt}`);
  return found;
}
function maxActive(run: Run, attempt = 0) {
  const events: { at: number; delta: number }[] = [];
  for (const entry of run.work?.jobs.filter((item) => item.attempt === attempt && item.startedAt && item.finishedAt) ?? []) {
    events.push({ at: Date.parse(entry.startedAt!), delta: 1 }, { at: Date.parse(entry.finishedAt!), delta: -1 });
  }
  events.sort((left, right) => left.at - right.at || left.delta - right.delta);
  let current = 0, peak = 0;
  for (const event of events) peak = Math.max(peak, current += event.delta);
  return peak;
}
function overlapMs(run: Run, left: string, right: string, attempt = 0) {
  const a = job(run, left, attempt), b = job(run, right, attempt);
  return Math.min(Date.parse(a.finishedAt!), Date.parse(b.finishedAt!)) - Math.max(Date.parse(a.startedAt!), Date.parse(b.startedAt!));
}
type Trace = { id: string; event: "start" | "end"; at: number; attempt: number; head: string; branch: string; model: string | null; copy: boolean; route: boolean; broken: boolean; met?: boolean | null };
function traces(path: string): Trace[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Trace);
}
function setupHits(stamp: string, workspace: string) {
  if (!existsSync(stamp)) return 0;
  return readFileSync(stamp, "utf8").split("\n").filter((line) => line === workspace).length;
}
function planOf(state: string) {
  return JSON.parse(readFileSync(join(state, "allocation/plan.json"), "utf8")) as { tasks: { id: string; outputs: string[]; dependsOn: string[] }[] };
}
function outputsOverlap(left: string[], right: string[]) {
  return left.some((path) => right.some((other) => covers(path, other) || covers(other, path)));
}

type Mode = "dag" | "conflict" | "normalize" | "overlap" | "reserved" | "correction" | "always-fail" | "blocked";
type Fixture = {
  root: string; project: string; baseSha: string; config: string; state: string; env: NodeJS.ProcessEnv;
  launch: string[]; launcher: string; stamp: string; trace: string; emit: string; mode: Mode;
};
type RunResult = { result: { stdout: string; stderr: string; exit: number }; run: Run; initial: Run };

function healthSource(expectedModel: string, copy: boolean) {
  const copyImport = copy ? " import {healthCopy} from './src/health-copy.ts';" : "";
  const copyCheck = copy ? "||body.copy!=='ok'||healthCopy!=='ok'" : "";
  return `import {Database} from 'bun:sqlite'; import {createApp} from './src/app.ts'; import {healthModel} from './src/db.ts';${copyImport} const db=new Database(':memory:'); const response=await createApp(db).request('/health'); const body=await response.json(); if(response.status!==200||body.status!=='ok'||body.model!==${JSON.stringify(expectedModel)}||healthModel!==${JSON.stringify(expectedModel)}${copyCheck}){ console.log('HEALTH_FAIL '+JSON.stringify({status:response.status,body,healthModel})); throw new Error('health failed'); } console.log('HTTP /health 200 '+JSON.stringify(body)); db.close();`;
}
function checksFor(mode: Mode) {
  const testCheck = { name: "fixture HTTP", argv: ["bun", "test"], timeoutMs: 20000 };
  if (mode === "normalize") return [testCheck, { name: "rename", argv: [process.execPath, "-e", "const fs=require('node:fs'); if(fs.existsSync('src/obsolete-helper.ts')||fs.existsSync('src/old-name.ts')) throw new Error('delete or old name remains'); if(!fs.readFileSync('src/new-name.ts','utf8').includes('renamed-marker')) throw new Error('rename missing'); console.log('DELETE_RENAME_OK');"], timeoutMs: 5000 }];
  if (mode === "conflict" || mode === "overlap" || mode === "reserved") return [testCheck];
  const dag = mode === "dag" || mode === "blocked";
  return [testCheck, { name: "health", argv: ["bun", "-e", healthSource(dag ? "tasks-v2" : "v2", dag)], timeoutMs: 15000 }];
}
function outputsFor(mode: Mode) {
  if (mode === "conflict") return ["dir/old.ts", "relocated/old.ts", "dir/new.ts"];
  if (mode === "normalize" || mode === "overlap") return ["src"];
  if (mode === "reserved") return ["src/app.ts"];
  if (mode === "correction" || mode === "always-fail") return ["src/db.ts", "src/app.ts"];
  return ["src/db.ts", "src/health-copy.ts", "src/app.ts"];
}
function fixture(mode: Mode, entry = launcher): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-git-workers-"))); roots.push(root);
  const project = join(root, "project"), bin = join(root, "bin"); mkdirSync(bin);
  cpSync(resolve(import.meta.dir, "../../../fixtures/zadania"), project, { recursive: true, filter: (source) => !source.endsWith("/.DS_Store") });
  writeFileSync(join(project, ".env.test"), "DATABASE_URL=./fixture-test.sqlite\nSECRET_TOKEN=fixture-secret-9382\n");
  if (mode === "conflict") {
    mkdirSync(join(project, "dir"));
    writeFileSync(join(project, "dir/old.ts"), 'export const old = "legacy-body";\nexport function keep(){ return "legacy-body"; }\n');
  }
  if (mode === "normalize") {
    writeFileSync(join(project, "src/obsolete-helper.ts"), "delete-me\n");
    writeFileSync(join(project, "src/old-name.ts"), "renamed-marker\n");
  }
  git(project, "init", "-b", "main");
  git(project, "add", ".");
  git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture base");
  git(project, "remote", "add", "origin", "https://example.invalid/fixture.git");
  const baseSha = git(project, "rev-parse", "HEAD"), config = readFileSync(join(project, ".git/config"), "utf8");
  for (const [name, source] of Object.entries({ cp: "/bin/cp", ps: "/bin/ps" })) symlinkSync(source, join(bin, name));
  writeFileSync(join(bin, "git"), `#!${process.execPath}
import {appendFileSync, existsSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
const args = process.argv.slice(2);
appendFileSync(join(import.meta.dir, "git-args.log"), JSON.stringify(args) + "\\n");
const dangerous = args.includes("--force") || args.includes("--force-with-lease") || args.includes("rebase") || args.includes("stash") || args.includes("push") || (args.includes("reset") && args.includes("--hard"));
if (dangerous) { console.error("forbidden git args: " + args.join(" ")); process.exit(97); }
if (args.includes("--ff-only")) {
  const flag = args.indexOf("-C");
  const cwd = flag >= 0 ? args[flag + 1] : process.cwd();
  const shown = spawnSync("/usr/bin/git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" });
  if (shown.status !== 0) { console.error(shown.stderr); process.exit(shown.status ?? 1); }
  const raw = shown.stdout.trim();
  const lock = join(raw.startsWith("/") ? raw : join(cwd, raw), "land.lock");
  if (!existsSync(lock)) { console.error("ff-only without land.lock at " + lock); process.exit(98); }
  writeFileSync(join(import.meta.dir, "lock-seen"), "held\\n");
}
const result = spawnSync("/usr/bin/git", args, { stdio: "inherit" });
process.exit(result.status === null ? 1 : result.status);
`);
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(bin, "bun"), `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nconst args=process.argv.slice(2); if(args[0]==='install'){writeFileSync(${JSON.stringify(join(root, "unexpected-install"))},'attempted');process.exit(88)}\nconst child=Bun.spawn([process.execPath,...args],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});process.exit(await child.exited);\n`);
  chmodSync(join(bin, "bun"), 0o755);
  const stub = `#!${process.execPath}
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
const args = process.argv.slice(2), mode = process.env.STUB_MODE ?? "", state = process.env.STUB_STATE ?? "";
appendFileSync(join(import.meta.dir, 'model-calls.jsonl'), JSON.stringify(args) + '\\n');
if (args[0] === 'models') { console.log(JSON.stringify({ models: [{ selector: 'openai-codex/gpt-6-luna' }, { selector: 'anthropic/claude-haiku-5-5' }] })); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
const last = args.at(-1) ?? "", prompt = last.startsWith('@') ? readFileSync(last.slice(1), 'utf8') : args.includes('--no-tools') ? await Bun.stdin.text() : last;
const label = last.startsWith('@') ? basename(last.slice(1)) : args.includes('--no-tools') ? 'queen' : 'arbiter';
function git(...argv) {
  const result = Bun.spawnSync(['git', ...argv], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function finish(paths, message) {
  if (paths.length) git('add', '--', ...paths);
  if (!git('status', '--porcelain')) return;
  git('-c', 'user.name=Worker', '-c', 'user.email=worker@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', message);
}
const plans = {
  dag: { rationale: 'Non-topological migration, copy, and endpoint', tasks: [
    { id: 'endpoint', instructions: 'Add /health from committed ancestors', dependsOn: ['model', 'copy'], outputs: ['src/app.ts'] },
    { id: 'model', instructions: 'Export healthModel from the migration', dependsOn: [], outputs: ['src/db.ts'] },
    { id: 'copy', instructions: 'Add independent health copy', dependsOn: [], outputs: ['src/health-copy.ts'] },
  ] },
  conflict: { rationale: 'Disjoint directory rename versus a new file', tasks: [
    { id: 'adder', instructions: 'Add dir/new.ts only', dependsOn: [], outputs: ['dir/new.ts'] },
    { id: 'mover', instructions: 'Move the whole old directory by renaming its only file', dependsOn: [], outputs: ['dir/old.ts', 'relocated/old.ts'] },
  ] },
  normalize: { rationale: 'Nested outputs of one owner', tasks: [
    { id: 'owner', instructions: 'Delete and rename inside src', dependsOn: [], outputs: ['src/app.ts', 'src'] },
  ] },
  overlap: { rationale: 'Cross-owner overlap', tasks: [
    { id: 'owner', instructions: 'Own src', dependsOn: [], outputs: ['src'] },
    { id: 'other', instructions: 'Own a nested file', dependsOn: [], outputs: ['src/app.ts'] },
  ] },
  reserved: { rationale: 'Reserved task id', tasks: [
    { id: 'integration', instructions: 'This id is reserved', dependsOn: [], outputs: ['src/app.ts'] },
  ] },
  correction: { rationale: 'Endpoint depends on a model that correction will advance', tasks: [
    { id: 'endpoint', instructions: 'Add /health from the model export', dependsOn: ['model'], outputs: ['src/app.ts'] },
    { id: 'model', instructions: 'Export healthModel', dependsOn: [], outputs: ['src/db.ts'] },
  ] },
  blocked: { rationale: 'Blocked model, independent copy, waiting endpoint', tasks: [
    { id: 'endpoint', instructions: 'Wait for the model', dependsOn: ['model'], outputs: ['src/app.ts'] },
    { id: 'model', instructions: 'Refuse the migration', dependsOn: [], outputs: ['src/db.ts'] },
    { id: 'copy', instructions: 'Finish independently', dependsOn: [], outputs: ['src/health-copy.ts'] },
  ] },
};
plans['always-fail'] = plans.correction;
if (label.startsWith('queen')) {
  const plan = plans[mode];
  writeFileSync(process.env.STUB_EMIT, JSON.stringify(plan));
  console.log(JSON.stringify(plan));
  process.exit(0);
}
if (label.startsWith('worker')) {
  if (!existsSync('node_modules/hono/package.json') || !existsSync('.env.test')) throw new Error('missing full environment');
  const assignment = JSON.parse(prompt.split('Your assignment:\\n')[1].split('\\n')[0]);
  const run = JSON.parse(readFileSync(join(state, 'run.json'), 'utf8'));
  const attempt = run.attempt;
  const dbText = existsSync('src/db.ts') ? readFileSync('src/db.ts', 'utf8') : '';
  const appText = existsSync('src/app.ts') ? readFileSync('src/app.ts', 'utf8') : '';
  const seen = { id: assignment.id, attempt, head: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), model: /healthModel = "([^"]+)"/.exec(dbText)?.[1] ?? null, copy: existsSync('src/health-copy.ts'), route: appText.includes('app.get("/health"'), broken: appText.includes('status: "broken"') };
  appendFileSync(process.env.STUB_TRACE, JSON.stringify({ event: 'start', at: Date.now(), ...seen }) + '\\n');
  // Barrier, not a pause: sibling workers are separate OS processes, so in dag mode model and copy each wait (up to 15 s)
  // for the other's marker. Both alive at once proves the overlap; a fixed sleep raced the siblings' setups under load (Q19).
  let met = null;
  if (mode === 'dag' && assignment.id !== 'endpoint') {
    const marker = (id) => join(import.meta.dir, 'barrier-' + id), sibling = assignment.id === 'model' ? 'copy' : 'model';
    writeFileSync(marker(assignment.id), 'here');
    for (const until = Date.now() + 15000; !existsSync(marker(sibling)) && Date.now() < until;) await Bun.sleep(20);
    met = existsSync(marker(sibling));
  }
  const pause = mode === 'blocked' && assignment.id === 'copy' ? 150 : 0;
  if (pause) await Bun.sleep(pause);
  if (mode === 'blocked' && assignment.id === 'model') {
    console.log(JSON.stringify({ status: 'blocked', report: 'Migration cannot be completed', reason: 'schema source is contradictory' }));
    process.exit(0);
  }
  if (assignment.id === 'model') {
    const version = mode === 'dag' || mode === 'blocked' ? 'tasks-v2' : mode === 'always-fail' || attempt === 0 ? 'v1' : 'v2';
    writeFileSync('src/db.ts', dbText.replace(/\\nexport const healthModel = ".*";\\n?/, '\\n') + '\\nexport const healthModel = "' + version + '";\\n');
    finish(['src/db.ts'], 'model ' + version);
  } else if (assignment.id === 'copy') {
    writeFileSync('src/health-copy.ts', 'export const healthCopy = "ok";\\n');
    finish(['src/health-copy.ts'], 'health copy');
  } else if (assignment.id === 'endpoint') {
    let source = appText;
    if (mode === 'correction' || mode === 'always-fail') {
      if (!source.includes('healthModel')) source = source.replace('import { migrate } from "./db.ts";', 'import { healthModel, migrate } from "./db.ts";');
      if (!source.includes('app.get("/health"')) source = source.replace('return app;', 'app.get("/health", (c) => c.json({ status: "broken", model: healthModel }));\\n  return app;');
      if (mode === 'correction' && attempt > 0) source = source.replace('status: "broken"', 'status: "ok"');
    } else {
      if (!source.includes('healthCopy')) source = source.replace('import { migrate } from "./db.ts";', 'import { healthModel, migrate } from "./db.ts";\\nimport { healthCopy } from "./health-copy.ts";');
      if (!source.includes('app.get("/health"')) source = source.replace('return app;', 'app.get("/health", (c) => c.json({ status: healthCopy, model: healthModel, copy: healthCopy }));\\n  return app;');
    }
    writeFileSync('src/app.ts', source);
    finish(['src/app.ts'], 'health endpoint');
  } else if (assignment.id === 'mover') {
    if (prompt.includes('dociągnij cel i rozwiąż konflikt')) { console.log(JSON.stringify({ status: 'ready', report: 'left the rename conflict open', reason: null })); process.exit(0); }
    mkdirSync('relocated');
    git('mv', 'dir/old.ts', 'relocated/old.ts');
    finish([], 'move old directory');
  } else if (assignment.id === 'adder') {
    writeFileSync('dir/new.ts', 'export const added = "new";\\n');
    finish(['dir/new.ts'], 'add new file in old directory');
  } else if (assignment.id === 'owner') {
    git('mv', 'src/old-name.ts', 'src/new-name.ts');
    git('rm', 'src/obsolete-helper.ts');
    finish([], 'rename and delete');
  }
  appendFileSync(process.env.STUB_TRACE, JSON.stringify({ event: 'end', at: Date.now(), met, ...seen }) + '\\n');
  console.log(JSON.stringify({ status: 'ready', report: assignment.id + ' ready', reason: null }));
  process.exit(0);
}
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
const match = prompt.match(/evidence\\/(checks-[^/"\\s]+\\.json)/);
const checks = match ? JSON.parse(readFileSync(join(state, 'evidence', match[1]), 'utf8')) : [];
const failed = mode === 'always-fail' || checks.some((check) => check.exit !== 0);
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'stub-session', structured_output: { candidate: schema.properties.candidate.enum[0], verdict: failed ? 'FAIL' : 'PASS', criteria: [{ id: 'http', passed: !failed, evidence: failed ? 'HEALTH_FAIL observed' : 'HTTP tests passed on exact commit' }] }, usage: { input_tokens: 41, output_tokens: 17 }, total_cost_usd: 0 }));
`;
  writeFileSync(join(bin, "omp"), stub); writeFileSync(join(bin, "claude"), stub);
  chmodSync(join(bin, "omp"), 0o755); chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}\nconst pane={pane_id:'stub',terminal_id:'stub-terminal',tab_id:'king-tab',workspace_id:'workspace'}; console.log(JSON.stringify({result:{panes:[pane],pane,process_info:{shell_pid:100,foreground_process_group_id:100}}}));\n`);
  chmodSync(join(bin, "herdr"), 0o755);
  const state = join(project, ".git/caissa/job");
  const stamp = join(root, "setup-hits.log"), trace = join(root, "worker-trace.jsonl"), emit = join(root, "queen-emitted.json");
  // Instrument Q19: a loaded machine finishes sibling setups at different times; CAISSA_TEST_SETUP_SKEW_MS delays only the copy worker's setup.
  const skewMs = Number(process.env.CAISSA_TEST_SETUP_SKEW_MS ?? 0);
  const setupSkew = skewMs > 0 ? `if(realpathSync(process.cwd()).endsWith('/copy')) Bun.sleepSync(${skewMs}); ` : "";
  const brief = {
    goal: "Exercise multi-worker git delivery", context: "Full fixture project", constraints: [], inputs: ["src/app.ts"], outputs: outputsFor(mode),
    acceptance: [{ id: "http", requirement: "Health and existing HTTP persistence stay strict", files: ["src/app.ts"] }],
    setup: { argv: [process.execPath, "-e", `const {appendFileSync,realpathSync}=require('node:fs'); appendFileSync(${JSON.stringify(stamp)}, realpathSync(process.cwd())+"\\n"); ${setupSkew}const child=Bun.spawnSync(["bun","run","setup"],{stdout:"pipe",stderr:"pipe",env:process.env}); if(child.stdout?.length) process.stdout.write(child.stdout); if(child.stderr?.length) process.stderr.write(child.stderr); process.exit(child.exitCode??1);`], timeoutMs: 20000 },
    checks: checksFor(mode), timeouts: { agentMs: 20000 },
  };
  writeFileSync(join(root, "brief.json"), JSON.stringify(brief));
  writeFileSync(join(root, "models.json"), JSON.stringify({ queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } }));
  const env = { ...process.env, PATH: bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: join(root, "socket"), STUB_MODE: mode, STUB_STATE: state, STUB_TRACE: trace, STUB_EMIT: emit };
  const launch = ["deliver", project, "--id", "job", "--proposal", proposalFor(project, state, brief), "--models", join(root, "models.json"), "--go", "approved fixture job"];
  return { root, project, baseSha, config, state, env, launch, launcher: entry, stamp, trace, emit, mode };
}

async function cli(entry: string, args: string[], env: NodeJS.ProcessEnv) {
  if (args[0] === "deliver") args = freshProposal(args);
  const child = Bun.spawn([process.execPath, entry, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}
async function execute(f: Fixture): Promise<RunResult> {
  const dispatched = await cli(f.launcher, f.launch, f.env);
  if (dispatched.exit !== 0) throw new Error(dispatched.stderr || dispatched.stdout);
  const initial: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  if (initial.mode !== "integrate") throw new Error(`Expected integrate mode, got ${initial.mode}`);
  const result = await cli(f.launcher, ["_run", f.state, initial.token], f.env);
  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  track(run);
  return { result, run, initial };
}
function expectUntouched(f: Fixture, head = f.baseSha) {
  expect(git(f.project, "rev-parse", "HEAD")).toBe(head);
  expect(git(f.project, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(readFileSync(join(f.project, ".git/config"), "utf8")).toBe(f.config);
  expect(existsSync(join(f.root, "unexpected-install"))).toBe(false);
}
function expectRetainedBranches(f: Fixture, run: Run) {
  expect(hasRef(f.project, "refs/heads/caissa/job/integration")).toBe(true);
  expect(run.git?.branch).toBe("caissa/job/integration");
  for (const entry of run.work?.jobs.filter((item) => item.branch) ?? []) {
    expect(hasRef(f.project, `refs/heads/${entry.branch}`)).toBe(true);
    if (entry.resultCommit) expect(isAncestor(f.project, entry.resultCommit, `refs/heads/${entry.branch}`)).toBe(true);
  }
}
function expectNoPathAssembly(f: Fixture, run: Run) {
  expect(existsSync(join(f.state, "assemblies"))).toBe(false);
  expect(existsSync(join(f.state, "workers"))).toBe(false);
  const integration = JSON.parse(readEvidence(f.state, `integration-${run.attempt}.json`)) as { sources: { id: string; commit: string }[]; sha: string };
  expect(integration.sha).toBe(run.candidateSha!);
  expect(integration.sources.every((source) => source.commit && !("digest" in source))).toBe(true);
}

export type GitWorkerSmoke = {
  phase: string; candidateSha: string; candidateTree: string; landedSha: string; integration: string;
  http: string; targetStatus: string; targetTests: string; state: string;
  queenTools: "none"; queenDurationMs: number;
  maxActive: number; overlapMs: number; rounds: number; totalMs: number;
  setupCalls: number; checkCalls: number; preflightCalls: number;
  tasks: { id: string; branch: string; commit: string }[];
};
async function landedHealth(project: string, expectedModel: string, copy: boolean) {
  const child = Bun.spawn([process.execPath, "-e", healthSource(expectedModel, copy)], { cwd: project, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG ?? "C.UTF-8", ...(process.env.CAISSA_HOME ? { CAISSA_HOME: process.env.CAISSA_HOME } : {}) } });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0) throw new Error(stderr || stdout || "landed health failed");
  return stdout.trim();
}
export async function smokeGitWorkers(): Promise<GitWorkerSmoke> {
  const f = fixture("dag");
  const briefPath = join(f.root, "brief.json");
  const brief = JSON.parse(readFileSync(briefPath, "utf8"));
  brief.inputs.push("test/app.test.ts");
  setBrief(f, brief);
  try {
    const { result, run } = await execute(f);
    if (result.exit !== 0) throw new Error(result.stderr || result.stdout);
    const queenEvidence = JSON.parse(readFileSync(join(f.state, "evidence/queen-0.exit.json"), "utf8")) as { argv: string[]; durationMs: number };
    if (!queenEvidence.argv.includes("--no-tools") || !queenEvidence.argv.includes("--no-extensions") ||
        !queenEvidence.argv.includes(join(import.meta.dir, "omp-read-only.yml")) || queenEvidence.argv.includes("--tools")) {
      throw new Error("Queen planning exposed tools.");
    }
    const tasks = ["model", "copy", "endpoint"].map((id) => job(run, id));
    const targetTests = Bun.spawnSync([process.execPath, "test"], { cwd: f.project, env: f.env, stdout: "pipe", stderr: "pipe" });
    if (targetTests.exitCode !== 0) throw new Error(targetTests.stderr.toString() || targetTests.stdout.toString());
    const targetStatus = git(f.project, "status", "--porcelain");
    if (targetStatus !== "") throw new Error(`Job dirtied target: ${targetStatus}`);
    const proof: GitWorkerSmoke = {
      phase: run.phase, candidateSha: run.candidateSha!, candidateTree: run.candidateTree!, landedSha: run.landedSha!,
      integration: run.git?.branch ?? "", http: await landedHealth(f.project, "tasks-v2", true),
      targetStatus, targetTests: "bun test passed in target", state: f.state,
      queenTools: "none", queenDurationMs: queenEvidence.durationMs,
      maxActive: maxActive(run), overlapMs: overlapMs(run, "model", "copy"), rounds: run.metrics?.rounds ?? 0, totalMs: run.metrics?.totalMs ?? 0,
      setupCalls: readFileSync(f.stamp, "utf8").trim().split("\n").length,
      checkCalls: evidenceNames(f.state).filter((name) => /^check-.*\.stdout$/.test(name)).length,
      preflightCalls: readFileSync(join(f.root, "bin/model-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]).filter((args) => args[0] === "models" || args[0] === "auth").length,
      tasks: tasks.map((item) => ({ id: item.id, branch: item.branch!, commit: item.resultCommit! })),
    };
    if (proof.phase !== "complete" || proof.integration !== "caissa/job/integration" || !proof.http.includes("HTTP /health 200") || proof.maxActive !== 2 || proof.overlapMs <= 0) {
      throw new Error(`Smoke contract failed: ${JSON.stringify(proof)}`);
    }
    console.log(`GIT_WORKERS_SMOKE ${JSON.stringify(proof)}`);
    return proof;
  } finally { cleanup(); }
}

if (!smokeEntry) {

test("K1 non-topological DAG keeps two workers active, lands HTTP, and does not assemble by path", async () => {
  const f = fixture("dag"), { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(run.attempt).toBe(0);
  expect(run.git?.branch).toBe("caissa/job/integration");
  expect(run.landedSha).toBe(run.candidateSha);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(git(f.project, "rev-parse", "refs/heads/caissa/job/integration")).toBe(run.candidateSha!);
  const emitted = JSON.parse(readFileSync(f.emit, "utf8")) as { tasks: { id: string }[] };
  expect(emitted.tasks.map((task) => task.id)).toEqual(["endpoint", "model", "copy"]);
  expect(planOf(f.state).tasks.map((task) => task.id)).toEqual(["endpoint", "model", "copy"]);
  const model = job(run, "model"), copy = job(run, "copy"), endpoint = job(run, "endpoint");
  for (const item of [model, copy, endpoint]) {
    expect(item.phase).toBe("complete");
    expect(isAbsolute(item.workspace)).toBe(true);
    expect(item.workspace.split("/")).not.toContain(".git");
    expect(item.workspace.startsWith(f.project + "/")).toBe(false);
    expect(item.branch).toBe(`caissa/job/${item.id}`);
    expect(item.startSha).toMatch(/^[0-9a-f]{40}$/);
    expect(item.resultCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(item.resultTree).toMatch(/^[0-9a-f]{40}$/);
    expect(hasRef(f.project, `refs/heads/${item.branch}`)).toBe(true);
    expect(existsSync(item.workspace)).toBe(false);
    expect(setupHits(f.stamp, item.workspace)).toBe(1);
    expect(existsSync(join(f.state, "evidence", `setup-worker-${item.id}.json`))).toBe(true);
  }
  expect(endpoint.dependencies).toEqual([{ id: "model", commit: model.resultCommit! }, { id: "copy", commit: copy.resultCommit! }]);
  expect(isAncestor(f.project, model.resultCommit!, endpoint.startSha!)).toBe(true);
  expect(isAncestor(f.project, copy.resultCommit!, endpoint.startSha!)).toBe(true);
  expect(isAncestor(f.project, endpoint.startSha!, endpoint.resultCommit!)).toBe(true);
  expect(names(f.project, endpoint.startSha!, endpoint.resultCommit!)).toEqual(["src/app.ts"]);
  expect(names(f.project, model.startSha!, model.resultCommit!)).toEqual(["src/db.ts"]);
  expect(names(f.project, copy.startSha!, copy.resultCommit!)).toEqual(["src/health-copy.ts"]);
  expect(treeHas(f.project, model.resultCommit!, "src/health-copy.ts")).toBe(false);
  expect(git(f.project, "show", `${copy.resultCommit}:src/db.ts`)).not.toContain("healthModel");
  expect(git(f.project, "show", `${endpoint.startSha}:src/db.ts`)).toContain('healthModel = "tasks-v2"');
  expect(treeHas(f.project, endpoint.startSha!, "src/health-copy.ts")).toBe(true);
  expect(git(f.project, "show", `${endpoint.startSha}:src/app.ts`)).not.toContain('app.get("/health"');
  for (const item of [model, copy, endpoint]) expect(isAncestor(f.project, item.resultCommit!, run.candidateSha!)).toBe(true);
  expect(merged(f.root, model.resultCommit!)).toBe(true);
  expect(merged(f.root, copy.resultCommit!)).toBe(true);
  expect(merged(f.root, endpoint.resultCommit!)).toBe(true);
  const seen = traces(f.trace).filter((entry) => entry.event === "start");
  expect(seen.find((entry) => entry.id === "model")).toMatchObject({ copy: false, route: false, model: null });
  expect(seen.find((entry) => entry.id === "copy")).toMatchObject({ copy: false, route: false, model: null });
  expect(seen.find((entry) => entry.id === "endpoint")).toMatchObject({ copy: true, route: false, model: "tasks-v2" });
  expect(traces(f.trace).filter((entry) => entry.event === "end" && entry.id !== "endpoint").map((entry) => [entry.id, entry.met]).sort()).toEqual([["copy", true], ["model", true]]);
  expect(maxActive(run)).toBe(2);
  expect(overlapMs(run, "model", "copy")).toBeGreaterThan(0);
  expect(Date.parse(endpoint.startedAt!)).toBeGreaterThanOrEqual(Math.max(Date.parse(model.finishedAt!), Date.parse(copy.finishedAt!)));
  expect(readEvidence(f.state, "worker-0-endpoint.prompt.md")).toContain(model.resultCommit!);
  const checks = JSON.parse(readEvidence(f.state, "checks-0.json")) as { name: string; exit: number; stdout: string }[];
  expect(checks.every((check) => check.exit === 0)).toBe(true);
  expect(readFileSync(checks.find((check) => check.name === "health")!.stdout, "utf8")).toContain("HTTP /health 200");
  expect(await landedHealth(f.project, "tasks-v2", true)).toContain("HTTP /health 200");
  expect(existsSync(run.git!.path)).toBe(false);
  expectNoPathAssembly(f, run);
  expectSafeArgs(f.root);
  expect(existsSync(join(f.root, "bin/lock-seen"))).toBe(true);
  expectUntouched(f, run.candidateSha!);
}, 240000);

test("K2 a legal directory rename conflicts with a new file in the old directory, gets two repair rounds and leaves the target untouched", async () => {
  // mover owns dir/old.ts and relocated/old.ts. adder owns only dir/new.ts. Git's directory-rename
  // then suggests dir/new.ts -> relocated/new.ts. The scopes do not overlap and capture must accept both.
  // The incoming mover gets the repair rounds; this stub leaves the merge open, so the job ends in triage.
  const f = fixture("conflict"), { result, run } = await execute(f);
  expect(result.exit).toBe(1);
  expect(run).toMatchObject({ phase: "triage", reason: "triage", requiresDecision: true, attempt: 2 });
  expect(run.targetConflict).toMatchObject({ paths: ["relocated/new.ts"], owners: ["mover"] });
  expect(readEvidence(f.state, "worker-1-mover.prompt.md")).toContain("dociągnij cel i rozwiąż konflikt");
  expect(run.adoptedSha).toBe(run.candidateSha);
  expect(run.landedSha).toBeUndefined();
  const stored = planOf(f.state);
  const moverPlan = stored.tasks.find((task) => task.id === "mover")!, adderPlan = stored.tasks.find((task) => task.id === "adder")!;
  expect(outputsOverlap(moverPlan.outputs, adderPlan.outputs)).toBe(false);
  const mover = job(run, "mover"), adder = job(run, "adder");
  expect(mover.phase).toBe("complete");
  expect(adder.phase).toBe("complete");
  expect(names(f.project, f.baseSha, mover.resultCommit!)).toEqual(["dir/old.ts", "relocated/old.ts"]);
  expect(names(f.project, f.baseSha, adder.resultCommit!)).toEqual(["dir/new.ts"]);
  expect(recordedArgs(f.root).some((args) => args.includes("merge") && args.includes("--abort"))).toBe(true);
  expect(gitOk(run.git!.path, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toBe(false);
  expect(existsSync(join(f.state, "evidence/arbiter-0.prompt.md"))).toBe(false);
  expect(existsSync(join(f.state, "evidence/checks-0.json"))).toBe(false);
  expect(existsSync(run.git!.path)).toBe(true);
  expect(existsSync(mover.workspace)).toBe(true);
  expect(existsSync(adder.workspace)).toBe(true);
  expectRetainedBranches(f, run);
  expect(existsSync(join(f.project, "dir/old.ts"))).toBe(true);
  expect(existsSync(join(f.project, "dir/new.ts"))).toBe(false);
  expect(existsSync(join(f.project, "relocated/old.ts"))).toBe(false);
  expectUntouched(f);
  expect(existsSync(join(f.state, "assemblies"))).toBe(false);
}, 240000);

test("K3 nested outputs normalize, delete and rename land, and cross-owner overlap is rejected before workers", async () => {
  const nested = fixture("normalize"), nestedRun = await execute(nested);
  expect(nestedRun.result.exit, nestedRun.result.stderr).toBe(0);
  expect(planOf(nested.state).tasks[0]?.outputs).toEqual(["src"]);
  const owner = job(nestedRun.run, "owner");
  expect(git(nested.project, "diff", "--name-status", "--find-renames", `${owner.startSha}..${owner.resultCommit}`)).toContain("src/old-name.ts\tsrc/new-name.ts");
  expect(git(nested.project, "diff", "--name-status", `${owner.startSha}..${owner.resultCommit}`)).toContain("D\tsrc/obsolete-helper.ts");
  expect(treeHas(nested.project, nestedRun.run.candidateSha!, "src/obsolete-helper.ts")).toBe(false);
  expect(treeHas(nested.project, nestedRun.run.candidateSha!, "src/old-name.ts")).toBe(false);
  expect(git(nested.project, "show", `${nestedRun.run.candidateSha}:src/new-name.ts`)).toContain("renamed-marker");
  const checks = JSON.parse(readEvidence(nested.state, "checks-0.json")) as { name: string; stdout: string }[];
  const renameCheck = checks.find((check) => check.name === "rename")!;
  expect(readFileSync(renameCheck.stdout, "utf8")).toContain("DELETE_RENAME_OK");
  expect(existsSync(owner.workspace)).toBe(false);
  expect(hasRef(nested.project, "refs/heads/caissa/job/owner")).toBe(true);

  const overlap = fixture("overlap"), rejected = await execute(overlap);
  expect(rejected.result.exit).toBe(1);
  expect(rejected.run.phase).toBe("blocked");
  expect(rejected.run.problem).toMatch(/Output ownership conflict/);
  expect(rejected.run.problem).toMatch(/overlaps/);
  expect(rejected.run.work).toBeUndefined();
  expect(evidenceNames(overlap.state).some((name) => name.startsWith("worker-"))).toBe(false);
  expect(hasRef(overlap.project, "refs/heads/caissa/job/owner")).toBe(false);
  expect(hasRef(overlap.project, "refs/heads/caissa/job/other")).toBe(false);
  expect(existsSync(join(overlap.state, "allocation/plan.json"))).toBe(false);
  expectUntouched(overlap);

  const reserved = fixture("reserved"), held = await execute(reserved);
  expect(held.result.exit).toBe(1);
  expect(held.run.phase).toBe("blocked");
  expect(held.run.problem).toContain("Task ID integration is reserved");
  expect(held.run.work?.jobs).toEqual([]);
  expect(evidenceNames(reserved.state).some((name) => name.startsWith("worker-"))).toBe(false);
  expect(planOf(reserved.state).tasks[0]?.id).toBe("integration");
  expectUntouched(reserved);
}, 240000);

test("K4 correction reuses the branch, merges the new ancestor, and lands without a second setup", async () => {
  const f = fixture("correction"), { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(run.attempt).toBe(1);
  expect(run.verdict).toBe("PASS");
  expect(run.landedSha).toBe(run.candidateSha);
  const priorModel = job(run, "model", 0), laterModel = job(run, "model", 1);
  const priorEndpoint = job(run, "endpoint", 0), laterEndpoint = job(run, "endpoint", 1);
  expect(laterModel.workspace).toBe(priorModel.workspace);
  expect(laterModel.branch).toBe(priorModel.branch);
  expect(laterEndpoint.workspace).toBe(priorEndpoint.workspace);
  expect(laterEndpoint.branch).toBe("caissa/job/endpoint");
  expect(priorModel.resultCommit).not.toBe(laterModel.resultCommit);
  expect(laterEndpoint.dependencies).toEqual([{ id: "model", commit: laterModel.resultCommit! }]);
  expect(git(f.project, "rev-parse", `${laterEndpoint.startSha!}^1`)).toBe(priorEndpoint.resultCommit!);
  expect(isAncestor(f.project, laterModel.resultCommit!, laterEndpoint.startSha!)).toBe(true);
  expect(isAncestor(f.project, priorEndpoint.resultCommit!, laterEndpoint.resultCommit!)).toBe(true);
  expect(git(f.project, "show", `${laterModel.resultCommit}:src/db.ts`)).toContain('healthModel = "v2"');
  expect(git(f.project, "show", `${run.candidateSha}:src/app.ts`)).toContain('status: "ok"');
  const modelStart = traces(f.trace).find((entry) => entry.event === "start" && entry.id === "model" && entry.attempt === 1);
  const endpointStart = traces(f.trace).find((entry) => entry.event === "start" && entry.id === "endpoint" && entry.attempt === 1);
  expect(modelStart).toMatchObject({ head: priorModel.resultCommit, branch: "caissa/job/model", model: "v1" });
  expect(endpointStart).toMatchObject({ model: "v2", broken: true, branch: "caissa/job/endpoint" });
  const prompt = readEvidence(f.state, "worker-1-endpoint.prompt.md");
  expect(prompt).toContain("HEALTH_FAIL");
  expect(prompt).toContain("No arbiter review this round: red checks health (exit 1).");
  expect(prompt).toContain("W całości najwyżej raz: `health` (czerwony w poprzedniej rundzie, po poprawce).");
  expect(prompt).toContain('"name":"health","argv":["bun","-e"');
  expect(prompt).toContain(laterModel.resultCommit!);
  // An omp worker ends with the report buttons, not with the status/reason schema.
  expect(prompt).not.toContain("Return ONLY");
  expect(prompt.trimEnd().split("\n").at(-4)).toStartWith("Finish ONLY by calling one tool");
  expect(readEvidence(f.state, "worker-1-model.prompt.md")).toContain("HEALTH_FAIL");
  expect(setupHits(f.stamp, laterModel.workspace)).toBe(1);
  expect(setupHits(f.stamp, laterEndpoint.workspace)).toBe(1);
  expect(JSON.parse(readEvidence(f.state, "checks-1.json"))).toEqual(expect.arrayContaining([expect.objectContaining({ name: "health", exit: 0 })]));
  // Red health check in round 0: no arbiter call; green checks in round 1: the arbiter judges as before.
  expect(evidenceNames(f.state).some((name) => name.startsWith("arbiter-0"))).toBe(false);
  expect(arbiterCalls(f)).toBe(1);
  expect(JSON.parse(readEvidence(f.state, "arbiter-1.json")).verdict).toBe("PASS");
  expect(existsSync(join(f.state, "evidence/worker-2-endpoint.prompt.md"))).toBe(false);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(existsSync(laterEndpoint.workspace)).toBe(false);
  expect(hasRef(f.project, "refs/heads/caissa/job/endpoint")).toBe(true);
  expect(await landedHealth(f.project, "v2", false)).toContain("HTTP /health 200");
}, 240000);

test("K4 two failing corrections triage without a third round or a weaker check", async () => {
  const f = fixture("always-fail"), { result, run } = await execute(f);
  expect(result.exit).toBe(1);
  expect(run.phase).toBe("triage");
  expect(run.attempt).toBe(2);
  expect(run.verdict).toBe("FAIL");
  expect(run.landedSha).toBeUndefined();
  const approved = JSON.parse(readFileSync(join(f.state, "approved/brief.json"), "utf8")) as { checks: { argv: string[] }[] };
  for (const attempt of [0, 1, 2]) {
    const checks = JSON.parse(readEvidence(f.state, `checks-${attempt}.json`)) as { name: string; argv: string[]; exit: number }[];
    expect(checks.map((check) => check.argv)).toEqual(approved.checks.map((check) => check.argv));
    expect(checks.find((check) => check.name === "health")?.exit).not.toBe(0);
    expect(existsSync(join(f.state, "evidence", `worker-${attempt}-endpoint.prompt.md`))).toBe(true);
  }
  expect(evidenceNames(f.state).some((name) => name.startsWith("worker-3-") || name.startsWith("arbiter-") || name.startsWith("checks-3"))).toBe(false);
  expect(arbiterCalls(f)).toBe(0);
  const noArbiter = "health (exit 1)";
  expect(run.redChecks).toEqual([noArbiter]);
  expect(readFileSync(join(f.state, "handoff.md"), "utf8")).toContain(`Ocena kandydata: bez arbitra, czerwony check: ${noArbiter}.`);
  expect(readFileSync(join(f.state, "mapa.html"), "utf8")).toContain(`do decyzji gracza · bez arbitra, czerwony check: ${noArbiter}`);
  expect(JSON.parse(readFileSync(join(f.state, "../ksiega.jsonl"), "utf8").trim()).problem).toContain(`No arbiter in the last round: red checks ${noArbiter}.`);
  const from = await cli(f.launcher, ["deliver", f.project, "--id", "next", "--from", "job", "--brief", join(f.root, "brief.json"), "--models", join(f.root, "models.json"), "--go", "new decision"], f.env);
  expect(from.exit, from.stderr).toBe(0);
  const successor: Run = JSON.parse(readFileSync(join(f.state, "../next/run.json"), "utf8"));
  expect(successor.correction).toContain(`Its last round had no arbiter: red checks ${noArbiter}.`);
  expect(successor.correction).not.toContain("arbiter verdict");
  expect(existsSync(job(run, "endpoint", 2).workspace)).toBe(true);
  expect(existsSync(run.git!.path)).toBe(true);
  expect(setupHits(f.stamp, job(run, "model", 0).workspace)).toBe(1);
  expect(setupHits(f.stamp, job(run, "endpoint", 0).workspace)).toBe(1);
  expectRetainedBranches(f, run);
  expectUntouched(f);
}, 240000);


test("K5 a blocked worker retains its branch while the descendant and arbiter stay absent", async () => {
  const f = fixture("blocked"), { result, run } = await execute(f);
  expect(result.exit).toBe(1);
  expect(run.phase).toBe("blocked");
  const model = job(run, "model"), copy = job(run, "copy"), endpoint = job(run, "endpoint");
  expect(model.phase).toBe("blocked");
  expect(model.problem).toContain("Worker blocked");
  expect(model.resultCommit).toBeUndefined();
  expect(model.branch).toBe("caissa/job/model");
  expect(existsSync(model.workspace)).toBe(true);
  expect(hasRef(f.project, "refs/heads/caissa/job/model")).toBe(true);
  expect(copy.phase).toBe("complete");
  expect(copy.resultCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(treeHas(f.project, copy.resultCommit!, "src/health-copy.ts")).toBe(true);
  expect(endpoint.phase).toBe("blocked");
  expect(endpoint.problem).toContain("Blocked dependencies: model");
  expect(endpoint.startedAt).toBeUndefined();
  expect(endpoint.resultCommit).toBeUndefined();
  expect(hasRef(f.project, "refs/heads/caissa/job/endpoint")).toBe(false);
  expect(existsSync(join(f.state, "evidence/worker-0-endpoint.prompt.md"))).toBe(false);
  expect(existsSync(join(f.state, "evidence/setup-worker-endpoint.json"))).toBe(false);
  expect(evidenceNames(f.state).some((name) => name.startsWith("arbiter-"))).toBe(false);
  expect(run.problem).toContain("model:");
  expect(run.problem).toContain("endpoint:");
  expect(run.candidateSha).toBeUndefined();
  expect(existsSync(run.git!.path)).toBe(true);
  expect(existsSync(copy.workspace)).toBe(true);
  expectUntouched(f);
}, 240000);

}

if (import.meta.main && smokeEntry) {
  await smokeGitWorkers();
}
