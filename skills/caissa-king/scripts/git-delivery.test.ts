import "./test-home.ts";
import { askPlayer } from "./exits.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { launcher } from "./shared.ts";
import { freshProposal, proposalFor, setBrief } from "./test-proposal.ts";
import type { Brief, Run } from "./outcome.ts";
import { removeCheckout } from "./workspace.ts";
import { assertProcessesStopped, processAlive } from "./recovery.ts";

const roots: string[] = [], workspaces: string[] = [];
afterEach(() => {
  for (const path of workspaces.splice(0)) if (existsSync(path)) removeCheckout(path);
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function git(project: string, ...args: string[]) {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString().trim();
}
function landLock(project: string): string {
  const raw = git(project, "rev-parse", "--git-common-dir");
  return join(raw.startsWith("/") ? raw : join(project, raw), "land.lock");
}
function commitTarget(project: string, file: string, content: string, message: string) {
  writeFileSync(join(project, file), content);
  git(project, "add", "--", file);
  git(project, "-c", "user.name=Target", "-c", "user.email=target@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", message);
  return git(project, "rev-parse", "HEAD");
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
function evidenceText(state: string, prefix: string): string {
  const directory = join(state, "evidence");
  if (!existsSync(directory)) return "";
  return readdirSync(directory).filter((name) => name.startsWith(prefix)).map((name) => readFileSync(join(directory, name), "utf8")).join("\n");
}
async function cli(args: string[], env: NodeJS.ProcessEnv) {
  if (args[0] === "deliver") args = freshProposal(args);
  const child = Bun.spawn([process.execPath, launcher, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // The Herdr stub records submissions; drain a resumed controller separately,
  // after the launcher has returned, for assertions about the eventual outcome.
  if (args[0] === "resume" && exit === 0 && JSON.parse(stdout).phase === "queued") {
    const state = join(args[1]!, ".git/caissa", args[args.indexOf("--id") + 1]!);
    const run = JSON.parse(readFileSync(join(state, "run.json"), "utf8"));
    return cli(["_run", state, run.token, "--recover"], env);
  }
  return { stdout, stderr, exit };
}
type GitDeliveryFixture = {
  root: string;
  project: string;
  baseSha: string;
  config: string;
  state: string;
  env: NodeJS.ProcessEnv;
  launch: string[];
  brief: Brief;
  landLock: string;
  modeExpected: "integrate" | "candidate-only";
};
function fixture(mode = "edit", options: { candidateOnly?: boolean; dirtyAtGo?: string } = {}): GitDeliveryFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-git-delivery-"))); roots.push(root);
  const project = join(root, "project"), bin = join(root, "bin"); mkdirSync(bin);
  cpSync(resolve(import.meta.dir, "../../../fixtures/zadania"), project, { recursive: true, filter: (source) => !source.endsWith("/.DS_Store") });
  writeFileSync(join(project, ".env.test"), "DATABASE_URL=./fixture-test.sqlite\nSECRET_TOKEN=fixture-secret-9382\n");
  writeFileSync(join(project, "obsolete.md"), "delete this tracked output\n");
  git(project, "init", "-b", "main");
  git(project, "add", "."); git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture base");
  git(project, "remote", "add", "origin", "https://example.invalid/fixture.git");
  const baseSha = git(project, "rev-parse", "HEAD"), config = readFileSync(join(project, ".git/config"), "utf8");
  for (const [name, source] of Object.entries({ cat: "/bin/cat", cp: "/bin/cp", ps: "/bin/ps" })) symlinkSync(source, join(bin, name));
  writeFileSync(join(bin, "git"), `#!${process.execPath}
import {appendFileSync, existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
const args = process.argv.slice(2);
const flag = args.indexOf("-C");
const cwd = flag >= 0 ? args[flag + 1] : process.cwd();
appendFileSync(join(import.meta.dir, "git-args.log"), JSON.stringify(args) + "\\n");
const dangerous = args.includes("--force") || args.includes("--force-with-lease") || args.includes("rebase") || args.includes("stash") || args.includes("push") || (args.includes("reset") && args.includes("--hard"));
if (dangerous) { console.error("forbidden git args: " + args.join(" ")); process.exit(97); }
const crashFlag = join(import.meta.dir, "crash-stage");
const crashStage = existsSync(crashFlag) ? readFileSync(crashFlag, "utf8").trim() : "";
const state = ${JSON.stringify(join(project, ".git/caissa/job"))};
const marker = join(state, "crashed");
if (existsSync(join(import.meta.dir, "cleanup-fail")) && existsSync(join(state, "run.json")) && args.includes("worktree") && args.includes("remove")) {
  const saved = JSON.parse(readFileSync(join(state, "run.json"), "utf8"));
  const handoff = readFileSync(join(state, "handoff.md"), "utf8");
  writeFileSync(join(import.meta.dir, "cleanup-observed.json"), JSON.stringify({ phase: saved.phase, handoff }));
  console.error("injected cleanup failure"); process.exit(97);
}
function execGit(argv) {
  appendFileSync(join(import.meta.dir, "git-exec.log"), JSON.stringify({ cwd: process.cwd(), args: argv }) + "\\n");
  return spawnSync("/usr/bin/git", argv, { stdio: "inherit" });
}
function query(argv) {
  return spawnSync("/usr/bin/git", argv, { cwd, encoding: "utf8" });
}
function killController(name) {
  if (existsSync(marker)) return false;
  writeFileSync(marker, name);
  const run = JSON.parse(readFileSync(join(state, "run.json"), "utf8"));
  try { process.kill(run.controller, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  return true;
}
function indexLockPath() {
  const shown = query(["rev-parse", "--git-path", "index.lock"]);
  if (shown.status !== 0) { console.error(shown.stderr); process.exit(shown.status ?? 1); }
  const raw = shown.stdout.trim();
  return raw.startsWith("/") ? raw : join(cwd, raw);
}
if (args.includes("--ff-only")) {
  const shown = query(["rev-parse", "--git-common-dir"]);
  if (shown.status !== 0) { console.error(shown.stderr); process.exit(shown.status ?? 1); }
  const raw = shown.stdout.trim();
  const lock = join(raw.startsWith("/") ? raw : join(cwd, raw), "land.lock");
  if (!existsSync(lock)) { console.error("ff-only without land.lock at " + lock); process.exit(98); }
  writeFileSync(join(import.meta.dir, "lock-seen"), "held\\n");
}
const merging = args.includes("merge") && !args.includes("--abort") && !args.includes("--ff-only");
if (merging && crashStage.startsWith("merge-") && !existsSync(marker)) {
  const branch = query(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  const head = query(["rev-parse", "HEAD"]).stdout.trim();
  const other = args.at(-1);
  const contains = (ancestor, descendant) => ancestor === descendant || query(["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;
  const fastForward = contains(other, head) || contains(head, other);
  const ended = args.includes("--end-of-options");
  const parts = branch.split("/");
  const taskBranch = parts.length === 3 && parts[0] === "caissa" && parts[2] !== "integration";
  const kind = branch.endsWith("/integration") ? (ended ? "merge-integration" : "") : (ended && taskBranch ? "merge-ancestor" : "");
  if (!fastForward && kind === crashStage) {
    const injected = args.slice();
    injected.splice(injected.indexOf("merge") + 1, 0, "--no-commit", "--no-ff");
    const held = execGit(injected);
    if (query(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status !== 0) {
      console.error("round1 crash did not leave MERGE_HEAD");
      process.exit(96);
    }
    writeFileSync(indexLockPath(), "killed-git-index-lock" + String.fromCharCode(10));
    killController(crashStage);
    process.exit(held.status === 0 ? 99 : (held.status ?? 99));
  }
}
const result = execGit(args);
process.exit(result.status === null ? 1 : result.status);
`);
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(bin, "bun"), `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nconst args=process.argv.slice(2); if(args[0]==='install'){writeFileSync(${JSON.stringify(join(root, "unexpected-install"))},'attempted');process.exit(88)}\nconst child=Bun.spawn([process.execPath,...args],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});process.exit(await child.exited);\n`);
  chmodSync(join(bin, "bun"), 0o755);
  const stub = `#!${process.execPath}
import {readFileSync,writeFileSync,existsSync,unlinkSync,mkdirSync} from 'node:fs';
import {basename,join} from 'node:path';
const args=process.argv.slice(2), mode=process.env.STUB_MODE ?? "", target=process.env.STUB_TARGET ?? "", state=process.env.STUB_STATE ?? "";
if(args[0]==='models'){console.log(JSON.stringify({models:[{selector:'openai-codex/gpt-6-luna'},{selector:'anthropic/claude-haiku-5-5'}]}));process.exit(0)}
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'}));process.exit(0)}
const last=args.at(-1), prompt=last.startsWith('@')?readFileSync(last.slice(1),'utf8'):args.includes('--no-tools')?await Bun.stdin.text():last;
const label=last.startsWith('@')?basename(last.slice(1)):args.includes('--no-tools')?'queen':prompt.includes('Your assignment:')?'worker':'arbiter';
function git(...argv){const r=Bun.spawnSync(['git',...argv],{stdout:'pipe',stderr:'pipe'});if(r.exitCode)throw Error(r.stderr.toString()||r.stdout.toString());return r.stdout.toString().trim()}
function commitFile(path){git('add','--',path);git('-c','user.name=Worker','-c','user.email=worker@example.invalid','-c','commit.gpgsign=false','commit','-m','Write assigned source')}
function crash(stage){
 if(process.env.STUB_CRASH!==stage || existsSync(join(state,"crashed")))return;
 writeFileSync(join(state,"crashed"),stage);
 const run=JSON.parse(readFileSync(join(state,"run.json"),"utf8"));
 if(process.env.STUB_CRASH_ATTEMPT && run.attempt!==Number(process.env.STUB_CRASH_ATTEMPT)) { unlinkSync(join(state,"crashed")); return; }
 process.kill(run.controller,"SIGKILL");
 process.exit(0);
}
function commitTarget(file, content, message){
  if(!target) throw Error('missing STUB_TARGET');
  writeFileSync(join(target, file), content);
  git('-C', target, 'add', '--', file);
  git('-C', target, '-c', 'user.name=Target', '-c', 'user.email=target@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', message);
}
if(label.startsWith('queen')){
 if(mode==='queen-refusal'){console.log(JSON.stringify({status:'blocked',reason:'Missing domain decision',missing:['Choose domain']}));process.exit(0)}
 if(mode.startsWith('queen-invalid')){
  const marker=join(state,'queen-attempts'); const calls=existsSync(marker)?Number(readFileSync(marker,'utf8')):0; writeFileSync(marker,String(calls+1));
  if(calls===0 || mode==='queen-invalid-always'){console.log('not a plan');process.exit(0)}
  if(!prompt.includes('failed validation:'))throw Error('missing validation feedback');
 }
 if(mode==='opus-contract' && (!prompt.includes('laravel')||!prompt.includes('database')||prompt.includes('[redacted]')))throw Error('planning input was modified');
  const tasks=[{id:'author',instructions:'Add health endpoint and remove obsolete note',dependsOn:[],outputs:['src/app.ts','obsolete.md']}];
  if(mode==='scope-task'){
    tasks[0]={id:'author',instructions:'Update documentation only; do not edit code or tests because this task owns documentation',dependsOn:[],outputs:['obsolete.md']};
    tasks.push({id:'code-owner',instructions:'Preserve the health endpoint and verify the caller contract',dependsOn:['author'],outputs:['src/app.ts']});
  }
  if(mode==='conflict-owners') tasks.push({id:'note',instructions:'Add the worker note',dependsOn:[],outputs:['docs/note.md']});
 if(mode==='player-mixed') tasks.push({id:'note',instructions:'Add the player note',dependsOn:[],outputs:['docs/note.md']});
 if(mode==='nested-env')tasks[0].outputs=['src','obsolete.md'];
 if(mode.startsWith('generated'))tasks[0].outputs.push('gen');
 if(mode==='recovery-dag')tasks.push({id:'note',instructions:'Finish the recovery note',dependsOn:['author'],outputs:['docs/recovery.md']});
 if(mode==='merge-integration')tasks.push({id:'side',instructions:'Add an independent side note',dependsOn:[],outputs:['docs/side.md']});
 if(mode==='merge-ancestor'){
  tasks.push({id:'left',instructions:'Add the left note',dependsOn:[],outputs:['docs/left.md']});
  tasks.push({id:'right',instructions:'Add the right note',dependsOn:[],outputs:['docs/right.md']});
  tasks.push({id:'join',instructions:'Join the finished notes',dependsOn:['author','left','right'],outputs:['docs/join.md']});
 }
 const plan={rationale:mode==='opus-contract'?'laravel database':'Source change with optional dependent note',tasks};
 console.log(JSON.stringify(plan));process.exit(0);
}
if(label.startsWith('worker')){
  if(label.includes('-report.')){console.log(JSON.stringify({status:'ready',report:'Health endpoint implemented and checked by executor',reason:null}));process.exit(0)}
  if(mode.startsWith('worker-refusal')){
    if(mode==='worker-refusal-commit'){writeFileSync('src/app.ts',readFileSync('src/app.ts','utf8')+'\\n// useful but blocked work\\n');git('add','src/app.ts');git('-c','user.name=Worker','-c','user.email=worker@example.invalid','commit','-m','blocked partial work')}
    console.log(JSON.stringify({status:'blocked',report:'Cannot choose domain',reason:'Choose domain'}));process.exit(0);
  }
  if(!existsSync('node_modules/hono/package.json')||!existsSync('.env.test'))throw Error('missing full environment');
  if(!existsSync('package.json')||!existsSync('src/app.ts'))throw Error('not full project');
  if(mode==='scope-task' && label.includes('-code-owner.')){
    console.log(JSON.stringify({status:'ready',report:'The dependency already implemented the health criterion; preserve its code and caller test.',reason:null}));
    process.exit(0);
  }
  if(prompt.includes('dociągnij cel i rozwiąż konflikt')){
    const found=/git merge --no-edit ([0-9a-f]{40})/.exec(prompt);
    if(!found) throw Error('missing target merge command');
    if(process.env.STUB_CRASH==='worker') crash('worker');
    if(mode==='conflict-unresolved'){
      const merging=Bun.spawnSync(['git','rev-parse','-q','--verify','MERGE_HEAD'],{stdout:'pipe',stderr:'pipe'});
      if(merging.exitCode!==0) Bun.spawnSync(['git','merge','--no-edit',found[1]],{stdout:'pipe',stderr:'pipe'});
      console.log(JSON.stringify({status:'ready',report:'left the target merge unresolved',reason:null}));
      process.exit(0);
    }
    if(mode==='scope-extra-conflict'){
      writeFileSync('test/app.test.ts',git('show','HEAD:test/app.test.ts')+'\\n// target note\\n');
      git('add','--','test/app.test.ts');
      git('-c','user.name=Worker','-c','user.email=worker@example.invalid','-c','commit.gpgsign=false','commit','-m','resolve extra caller conflict');
      console.log(JSON.stringify({status:'ready',report:'test/app.test.ts: keep the health caller regression and the target note while resolving the same-line conflict.',reason:null}));
      process.exit(0);
    }
    const head=Bun.spawnSync(['git','rev-parse','-q','--verify','MERGE_HEAD'],{stdout:'pipe',stderr:'pipe'});
    if(head.exitCode!==0 || head.stdout.toString().trim()!==found[1]){
      const merge=Bun.spawnSync(['git','merge','--no-edit',found[1]],{stdout:'pipe',stderr:'pipe'});
      if(merge.exitCode===0){console.log(JSON.stringify({status:'ready',report:'target merged cleanly',reason:null}));process.exit(0);}
    }
    writeFileSync('src/app.ts', git('show','HEAD:src/app.ts'));
    git('add','--','src/app.ts');
    const note=Bun.spawnSync(['git','show','HEAD:docs/note.md'],{stdout:'pipe',stderr:'pipe'});
    if(note.exitCode===0){mkdirSync('docs',{recursive:true}); writeFileSync('docs/note.md', note.stdout.toString()); git('add','--','docs/note.md');}
    if(existsSync('gen.js')){Bun.spawnSync(['bun','gen.js']); git('add','--','gen/types.txt');}
    git('-c','user.name=Worker','-c','user.email=worker@example.invalid','-c','commit.gpgsign=false','commit','--no-edit','-m','resolve target conflict');
    console.log(JSON.stringify({status:'ready',report:'resolved target conflict',reason:null}));
    process.exit(0);
  }
  if((mode==='conflict-owners'||mode==='player-mixed') && label.includes('-note.')){
    mkdirSync('docs',{recursive:true});
    writeFileSync('docs/note.md','worker note\\n');
    commitFile('docs/note.md');
    console.log(JSON.stringify({status:'ready',report:'worker note',reason:null,...(mode==='player-mixed'?{realRun:{status:'nie',details:'Nie uruchomiono podglądu notatki.'},selfCheck:['Otwórz notatkę i przeczytaj wynik.']}: {})}));
    process.exit(0);
  }
  if(mode==='recovery-dag' && label.includes('-note.')){
    mkdirSync('docs',{recursive:true});
    if(existsSync('docs/recovery.md') && readFileSync('docs/recovery.md','utf8')!=='preserved WIP')throw Error('WIP lost');
    writeFileSync('docs/recovery.md','preserved WIP'); crash("worker");
    writeFileSync('docs/recovery.md','preserved WIP; finished');
    commitFile('docs/recovery.md');
    console.log(JSON.stringify({status:'ready',report:'dependent note finished',reason:null}));process.exit(0);
  }
  if(mode==='merge-integration' && label.includes('-side.')){
    mkdirSync('docs',{recursive:true}); writeFileSync('docs/side.md','side note' + String.fromCharCode(10));
    commitFile('docs/side.md');
    console.log(JSON.stringify({status:'ready',report:'side note',reason:null})); process.exit(0);
  }
  if(mode==='merge-ancestor' && label.includes('-left.')){
    mkdirSync('docs',{recursive:true}); writeFileSync('docs/left.md','left note' + String.fromCharCode(10));
    commitFile('docs/left.md');
    console.log(JSON.stringify({status:'ready',report:'left note',reason:null})); process.exit(0);
  }
  if(mode==='merge-ancestor' && label.includes('-right.')){
    mkdirSync('docs',{recursive:true}); writeFileSync('docs/right.md','right note' + String.fromCharCode(10));
    commitFile('docs/right.md');
    console.log(JSON.stringify({status:'ready',report:'right note',reason:null})); process.exit(0);
  }
  if(mode==='merge-ancestor' && label.includes('-join.')){
    mkdirSync('docs',{recursive:true}); writeFileSync('docs/join.md','joined note' + String.fromCharCode(10));
    commitFile('docs/join.md');
    console.log(JSON.stringify({status:'ready',report:'joined note',reason:null})); process.exit(0);
  }
  if(mode==='staged-env')git('add','-f','.env.test');
  if(mode==='move-before-freeze') commitTarget('before-freeze.txt', 'before-freeze\\n', 'before-freeze');
  if((mode==='conflict-line'||mode==='conflict-unresolved'||mode==='conflict-owners') && !existsSync(join(state,'target-moved'))){
    const moved=join(target,'src/app.ts');
    writeFileSync(moved, readFileSync(moved,'utf8').replace('return app;', 'app.get("/health", (c) => c.json({status:"moved"}));\\n  return app;'));
    git('-C', target, 'add', '--', 'src/app.ts');
    if(mode==='conflict-owners'){
      mkdirSync(join(target,'docs'),{recursive:true});
      writeFileSync(join(target,'docs/note.md'), 'target note\\n');
      git('-C', target, 'add', '--', 'docs/note.md');
    }
    git('-C', target, '-c', 'user.name=Target', '-c', 'user.email=target@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'target same line');
    writeFileSync(join(state,'target-moved'), '1');
  }
  if(mode.startsWith('generated') && !existsSync(join(state,'target-moved'))){
    writeFileSync('gen/schema/job.txt','job'+String.fromCharCode(10)); Bun.spawnSync(['bun','gen.js']);
    writeFileSync(join(target,'gen/schema/target.txt'),'target'+String.fromCharCode(10)); Bun.spawnSync(['bun','gen.js'],{cwd:target});
    git('-C', target, 'add', '--', 'gen');
    git('-C', target, '-c', 'user.name=Target', '-c', 'user.email=target@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'target schema');
    writeFileSync(join(state,'target-moved'),'1');
  }
  if(mode==='roadmap-rows' && !existsSync(join(state,'target-moved'))){
    writeFileSync('roadmap.md',readFileSync('roadmap.md','utf8').replace('| S-2 | todo |','| S-2 | done |')+'- S-2 done'+String.fromCharCode(10));
    commitTarget('roadmap.md',readFileSync(join(target,'roadmap.md'),'utf8').replace('| S-3 | proposed |','| S-3 | planning |')+'- S-0 done'+String.fromCharCode(10),'plan: S-3');
    writeFileSync(join(state,'target-moved'),'1');
  }
  const path='src/app.ts'; let source=readFileSync(path,'utf8'); if(!source.includes('app.get("/health"')) source=source.replace('return app;', 'app.get("/health", (c) => c.json({status:"ok"}));\\n  return app;'); writeFileSync(path, source);
  if(mode==='opus-contract'){mkdirSync('coverage',{recursive:true});writeFileSync('coverage/report.txt','worker artifact');writeFileSync('.DS_Store','artifact');console.error(readFileSync('.env','utf8'))}
  if(existsSync('obsolete.md')) unlinkSync('obsolete.md');
  if(mode.startsWith('scope-')){
    const file='test/app.test.ts';
    writeFileSync(file,readFileSync(file,'utf8')+'\\ntest("health endpoint caller returns the new response", async () => { const isolated=isolatedDatabaseUrl(requireDatabaseUrl()); try { await setup(isolated.url); const db=openDatabase(isolated.url); try { const result=await call(createApp(db),"/health"); expect(result.response.status).toBe(200); expect(result.body).toEqual({status:"ok"}); } finally { db.close(); } } finally { rmSync(isolated.dir,{recursive:true,force:true}); } });\\n');
    if(mode==='scope-extra-conflict' && !existsSync(join(state,'target-moved'))){
      commitTarget(file,readFileSync(join(target,file),'utf8')+'\\n// target note\\n','target same line');
      writeFileSync(join(state,'target-moved'),'1');
    }
  }
  if(mode==='commit' && git('status','--porcelain')){git('add','-A','--','src/app.ts','obsolete.md');git('-c','user.name=Worker','-c','user.email=worker@example.invalid','commit','-m','worker result')}
  if(process.env.STUB_CRASH==="worker" && mode!=='recovery-dag') crash("worker");
  console.error(readFileSync('.env.test','utf8'));
  if(mode==='worker-malformed'){console.log('Health endpoint implemented; inspect the actual result.');process.exit(0)}
  const player = mode.startsWith('player-') ? {realRun:{status:mode==='player-na'?'nie dotyczy':'tak',details:mode==='player-na'?'Zmieniono tylko opis.':'Uruchomiono zapytanie do programu: HTTP /health 200 ok.'},selfCheck:['Uruchom aplikację.','Otwórz /health i zobacz status ok.']} : {};
  if(mode==='player-invalid') player.selfCheck=[];
  console.log(JSON.stringify({status:'ready',report:mode==='scope-task'?'src/app.ts: implement the approved health criterion despite the documentation-only assignment; test/app.test.ts: update its caller regression for the new response.':mode.startsWith('scope-')?'test/app.test.ts: update the caller test for the new health response.':'Health endpoint added; obsolete note deleted',reason:null,...player}));
  process.exit(0);
}
const schema=JSON.parse(args[args.indexOf('--json-schema')+1]);
const checksPath=prompt.match(/Read (.*checks-[^\\n]+\\.json) and referenced/)[1];
for(const check of JSON.parse(readFileSync(checksPath,'utf8'))){for(const key of ['stdout','stderr']){if(!check[key].startsWith('/'))throw Error('relative check log');readFileSync(check[key],'utf8')}}
crash("arbiter");
const source=prompt.match(/candidate files at (.*)\\. Candidate identity:/)[1];
if(git('-C', source, 'rev-parse', 'HEAD')!==schema.properties.candidate.enum[0]) throw Error('arbiter wrong SHA');
if(git('-C', source, 'status', '--porcelain')) throw Error('arbiter dirty checkout');
if(existsSync(join(source,'.env.test'))||existsSync(join(source,'check-write.txt'))) throw Error('arbiter got check artifacts or secrets');
if(mode==='move-after-pass' && !existsSync(join(state,'evidence/arbiter-0.json'))) commitTarget('after-pass.txt', 'after-pass\\n', 'after-pass');
if(mode==='move-twice' || mode==='move-twice-docs'){
  const ext=mode==='move-twice' ? 'txt' : 'md';
  const name=existsSync(join(target,'after-pass-1.'+ext)) ? 'after-pass-2.'+ext : 'after-pass-1.'+ext;
  commitTarget(name, name+'\\n', name.replace('.'+ext,''));
}
if(mode==='dirty-land') writeFileSync(join(target,'landing-dirty.txt'), 'dirty after pass\\n');
const passed=Number(JSON.parse(readFileSync(join(state,"run.json"),"utf8")).attempt)>=Number(process.env.STUB_FAIL_UNTIL ?? "0");
console.log(JSON.stringify({type:'result',subtype:'success',session_id:'stub-session',structured_output:{candidate:schema.properties.candidate.enum[0],verdict:passed?'PASS':'FAIL',criteria:[{id:'http',passed,evidence:passed?'HTTP tests passed on exact commit':'Required result rejected for correction'}]},usage:{input_tokens:41,output_tokens:17},total_cost_usd:0}));
`;
  for (const name of ["omp", "claude"]) { writeFileSync(join(bin, name), stub); chmodSync(join(bin, name), 0o755); }
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}\nimport {appendFileSync} from 'node:fs'; import {join} from 'node:path'; appendFileSync(join(import.meta.dir,'herdr-calls.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n'); const pane={pane_id:'stub',terminal_id:'stub-terminal',tab_id:'king-tab',workspace_id:'workspace'}; console.log(JSON.stringify({result:{panes:[pane],pane,process_info:{shell_pid:100,foreground_process_group_id:100}}}));\n`); chmodSync(join(bin, "herdr"), 0o755);
  const state = join(project, ".git/caissa/job");
  const brief: Brief = {
    goal: "Add health endpoint", context: "Full fixture project", constraints: [], inputs: ["src/app.ts"], outputs: ["src/app.ts", "obsolete.md"],
    acceptance: [{ id: "http", requirement: "Health responds successfully; task persistence still works", files: ["src/app.ts"] }],
    setup: { argv: ["bun", "run", "setup"], timeoutMs: 5000 },
    checks: [
      { name: "HTTP", argv: ["bun", "test"], timeoutMs: 10000 },
      { name: "health smoke", argv: ["bun", "--env-file=.env.test", "-e", "import {Database} from 'bun:sqlite'; import {createApp} from './src/app.ts'; const db=new Database(process.env.DATABASE_URL); const response=await createApp(db).request('/health'); const body=await response.json(); if(response.status!==200||body.status!=='ok') throw Error('health failed'); console.log('HTTP /health 200 ok'); db.close();"] },
      { name: "mutating check", argv: ["bun", "-e", "await Bun.write('check-write.txt','ephemeral'); await Bun.write('src/app.ts','check mutation'); console.log(await Bun.file('.env.test').text())"] },
    ], timeouts: { agentMs: 5000 },
  };
  if (options.dirtyAtGo) writeFileSync(join(project, options.dirtyAtGo), "dirty at go\n");
  writeFileSync(join(root, "brief.json"), JSON.stringify(brief));
  writeFileSync(join(root, "models.json"), JSON.stringify({ queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } }));
  const env = { ...process.env, PATH: bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: join(root, "socket"), STUB_MODE: mode, STUB_TARGET: project, STUB_STATE: state };
  const launch = ["deliver", project, "--id", "job", "--proposal", proposalFor(project, state, brief), "--models", join(root, "models.json"), "--go", "approved fixture job", ...(options.candidateOnly ? ["--candidate-only"] : [])];
  return { root, project, baseSha, config, state, env, launch, brief, landLock: landLock(project), modeExpected: options.candidateOnly ? "candidate-only" as const : "integrate" as const };
}
async function execute(f: GitDeliveryFixture, afterGo?: () => void) {
  const dispatched = await cli(f.launch, f.env); expect(dispatched.exit, dispatched.stderr).toBe(0);
  const initial: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(initial.mode).toBe(f.modeExpected);
  expect(JSON.parse(readFileSync(join(f.state, "approved/brief.json"), "utf8")).delivery.mode).toBe(initial.mode);
  if (initial.expectedHead !== undefined) expect(initial.expectedHead).toBe(f.baseSha);
  if (initial.targetBranch !== undefined) expect(initial.targetBranch).toBe("main");
  afterGo?.();
  const result = await cli(["_run", f.state, initial.token], f.env);
  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  if (run.git?.path) workspaces.push(run.git.path);
  for (const path of new Set(run.work?.jobs.map((job) => job.workspace).filter(Boolean))) workspaces.push(path);
  for (const path of run.checkouts ?? []) workspaces.push(path);
  return { result, run, initial };
}
function allText(root: string): string {
  return readdirSync(root).map((name) => {
    const path = join(root, name);
    if (lstatSync(path).isDirectory()) return existsSync(join(path, ".git")) ? "" : allText(path);
    return readFileSync(path, "utf8");
  }).join("\n");
}
function expectInsulated(f: GitDeliveryFixture, run?: Run) {
  expect(readFileSync(join(f.project, ".git/config"), "utf8")).toBe(f.config);
  expect(git(f.project, "remote", "get-url", "origin")).toBe("https://example.invalid/fixture.git");
  expect(existsSync(join(f.root, "unexpected-install"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.project, "node_modules/hono/package.json"), "utf8")).name).toBe("hono");
  const setup = JSON.parse(readFileSync(join(f.state, "evidence/setup-worker.json"), "utf8"));
  expect(setup.method).toMatch(/^clone-(cow|copy)$/);
  expect(setup.status).toBe("ready");
  if (run?.git && existsSync(run.git.path)) {
    const dependency = "node_modules/hono/package.json";
    expect(lstatSync(join(f.project, dependency)).ino).not.toBe(lstatSync(join(run.git.path, dependency)).ino);
    writeFileSync(join(run.git.path, dependency), "private dependency edit");
    expect(JSON.parse(readFileSync(join(f.project, dependency), "utf8")).name).toBe("hono");
    expect(existsSync(join(run.git.path, "check-write.txt"))).toBe(false);
  }
}
function expectCandidate(f: GitDeliveryFixture, run: Run) {
  expect(run.candidateSha).toMatch(/^[0-9a-f]{40}$/);
  expect(git(f.project, "ls-tree", "-r", "--name-only", run.candidateSha!)).not.toMatch(/\.env|obsolete\.md|check-write\.txt/);
  expect(git(f.project, "show", `${run.candidateSha}:src/app.ts`)).toContain('app.get("/health"');
  expect(git(f.project, "show", `${run.candidateSha}:src/app.ts`)).not.toContain("check mutation");
  expect(git(f.project, "rev-parse", `${run.candidateSha}^{tree}`)).toBe(run.candidateTree!);
  expect(git(f.project, "rev-parse", "--verify", `refs/heads/${run.git!.branch}`)).toBe(run.candidateSha!);
}
function expectCleaned(f: GitDeliveryFixture, run: Run) {
  expect(run.checkouts?.length).toBeGreaterThan(0);
  for (const path of run.checkouts ?? []) expect(existsSync(path), path).toBe(false);
  expect(existsSync(run.git!.path)).toBe(false);
  expect(git(f.project, "worktree", "list")).not.toContain(run.git!.path);
  expect(existsSync(f.landLock)).toBe(false);
}
function expectIntegrated(f: GitDeliveryFixture, result: { exit: number; stderr: string }, run: Run) {
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(run.mode).toBe("integrate");
  expect(run.targetBranch).toBe("main");
  expect(run.attempt).toBe(0);
  expect(run.landedSha).toBe(run.candidateSha);
  expect(run.appliedCommit).toBe(run.candidateSha);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(git(f.project, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(git(f.project, "merge-base", "--is-ancestor", f.baseSha, run.candidateSha!)).toBe("");
  expect(git(f.project, "merge-base", "--is-ancestor", run.expectedHead!, run.candidateSha!)).toBe("");
  expect(readFileSync(join(f.project, "src/app.ts"), "utf8")).toContain('app.get("/health"');
  expect(existsSync(join(f.project, "obsolete.md"))).toBe(false);
  expect(git(f.project, "status", "--porcelain")).toBe("");
  expectCandidate(f, run);
  expectCleaned(f, run);
  expectInsulated(f);
  const pre = JSON.parse(readFileSync(join(f.state, "evidence/checks-0.json"), "utf8")) as { exit: number }[];
  expect(pre.every((check) => check.exit === 0)).toBe(true);
  expect(JSON.parse(readFileSync(join(f.state, "evidence/setup-checks-0.json"), "utf8")).method).toMatch(/^clone-(cow|copy)$/);
  expect(run.metrics?.rounds).toBe(1);
  for (const duration of Object.values(run.metrics!.stages)) expect(duration).toBeGreaterThanOrEqual(0);
  expectSafeArgs(f.root);
  expect(recordedArgs(f.root).some((args) => args.includes("merge") && args.includes("--ff-only") && args.includes(run.candidateSha!))).toBe(true);
  expect(existsSync(join(f.root, "bin/lock-seen"))).toBe(true);
  expect(existsSync(f.landLock)).toBe(false);
}
function expectBlocked(result: { exit: number }, run: Run) {
  expect(result.exit).toBe(1);
  expect(run.phase).toBe("blocked");
  expect(run.attempt).toBe(0);
  expect(existsSync(run.git!.path)).toBe(true);
  expect(git(run.git!.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(run.git!.branch);
}

test("K1 default integrate fast-forwards the evaluated commit and removes worktrees", async () => {
  for (const mode of ["edit", "commit"]) {
    const f = fixture(mode), { result, run } = await execute(f);
    expectIntegrated(f, result, run);
    expect(run.evaluationRevision).toBe(0);
    expect(run.expectedHead).toBe(f.baseSha);
    expect(existsSync(join(f.state, "evidence/checks-0-catchup-1.json"))).toBe(false);
    expect(existsSync(join(f.state, "evidence/arbiter-0-catchup-1.json"))).toBe(false);
    expect(run.git!.path.split("/")).not.toContain(".git");
    console.log(`FIXTURE_MEASUREMENT ${mode} integrate ${JSON.stringify(run.metrics)}`);
  }
}, 240000);

test("job copies cannot pollute target status or test discovery; status and resume retain handoff", async () => {
  const f = fixture();
  f.brief.inputs.push("test/app.test.ts");
  setBrief(f, f.brief);
  const before = git(f.project, "status", "--porcelain");
  const { result, run } = await execute(f);
  expectIntegrated(f, result, run);
  expect(existsSync(join(f.state, "approved/inputs/test/app.test.ts"))).toBe(true);
  expect(git(f.project, "status", "--porcelain")).toBe(before);
  const targetTests = Bun.spawnSync([process.execPath, "test"], { cwd: f.project, env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(targetTests.exitCode, targetTests.stderr.toString()).toBe(0);
  expect(git(f.project, "status", "--porcelain")).toBe(before);
  for (const command of ["status", "resume"]) {
    const response = await cli([command, f.project, "--id", "job"], f.env);
    expect(response.exit, response.stderr).toBe(0);
    const saved = JSON.parse(response.stdout);
    expect(saved.phase).toBe("complete");
    expect(saved.integrity).toBe("valid");
    expect(saved.report).toBe(join(f.state, "handoff.md"));
    expect(saved.landedSha).toBe(run.landedSha);
  }
  const inspected = await cli(["inspect", f.project], f.env);
  expect(inspected.exit, inspected.stderr).toBe(0);
  const snapshot = JSON.parse(inspected.stdout);
  expect(snapshot.job_state_root).toBe(join(f.project, ".git/caissa"));
  expect(snapshot.active_job_states).toContain(join(f.state, "run.json"));
}, 240000);

test("K2 candidate-only preserves the original and the audit branch", async () => {
  for (const mode of ["commit"]) {
    const f = fixture(mode, { candidateOnly: true }), { result, run } = await execute(f);
    expect(result.exit, result.stderr).toBe(0);
    expect(run.phase).toBe("complete");
    expect(run.mode).toBe("candidate-only");
    expect(run.attempt).toBe(0);
    expect(run.evaluationRevision ?? 0).toBe(0);
    expect(run.appliedCommit).toBeUndefined();
    expect(run.landedSha).toBeUndefined();
    expect(git(f.project, "rev-parse", "HEAD")).toBe(f.baseSha);
    expect(git(f.project, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readFileSync(join(f.project, "src/app.ts"), "utf8")).not.toContain('app.get("/health"');
    expect(existsSync(join(f.project, "obsolete.md"))).toBe(true);
    expect(git(f.project, "status", "--porcelain")).toBe("");
    expectCandidate(f, run);
    expectCleaned(f, run);
    expectInsulated(f);
    expect(readFileSync(join(f.state, "handoff.md"), "utf8").toLowerCase()).not.toContain("scalone lokalnie");
    expect(recordedArgs(f.root).some((args) => args.includes("--ff-only"))).toBe(false);
    expect(run.metrics!.stages.landMs).toBe(0);
    expectSafeArgs(f.root);
    console.log(`FIXTURE_MEASUREMENT ${mode} candidate-only ${JSON.stringify(run.metrics)}`);
  }
}, 240000);

test("K3 movement before freeze is contained", async () => {
  const movedByWorker = fixture("move-before-freeze");
  const workerRun = await execute(movedByWorker);
  expectIntegrated(movedByWorker, workerRun.result, workerRun.run);
  const workerMove = git(movedByWorker.project, "rev-list", "-n", "1", "--grep=before-freeze", workerRun.run.candidateSha!);
  expect(workerRun.run.expectedHead).toBe(workerMove);
  expect(workerRun.run.evaluationRevision).toBe(0);
  expect(git(movedByWorker.project, "show", `${workerRun.run.candidateSha}:before-freeze.txt`)).toContain("before-freeze");
  expect(existsSync(join(movedByWorker.state, "evidence/checks-0-catchup-1.json"))).toBe(false);
  expect(recordedArgs(movedByWorker.root).some((args) => args.includes("merge") && args.includes("--no-edit") && !args.includes("--ff-only") && args.includes(workerMove))).toBe(true);
  expect(workerRun.run.metrics!.stages.catchupMs).toBeGreaterThan(0);

  const afterGo = fixture("edit");
  let preRun = "";
  const goRun = await execute(afterGo, () => { preRun = commitTarget(afterGo.project, "pre-run.txt", "pre-run\n", "pre-run move"); });
  expect(goRun.initial.gitBase?.baseSha).toBe(afterGo.baseSha);
  expect(preRun).not.toBe(afterGo.baseSha);
  expectIntegrated(afterGo, goRun.result, goRun.run);
  expect(goRun.run.expectedHead).toBe(preRun);
  expect(goRun.run.evaluationRevision).toBe(0);
  expect(git(afterGo.project, "show", `${goRun.run.candidateSha}:pre-run.txt`)).toContain("pre-run");
  expect(recordedArgs(afterGo.root).some((args) => args.includes("merge") && args.includes("--no-edit") && args.includes(preRun))).toBe(true);

}, 240000);

test.each(["scope-extra", "scope-task"])("necessary tracked changes outside the primary assignment land and are disclosed: %s", async (mode) => {
  const f = fixture(mode);
  const { result, run } = await execute(f);
  expectIntegrated(f, result, run);
  const extras = mode === "scope-task" ? ["src/app.ts", "test/app.test.ts"] : ["test/app.test.ts"];
  expect(run.outOfScope).toEqual(extras);
  expect(git(f.project, "diff", "--name-only", f.baseSha, run.candidateSha!).split("\n").sort()).toEqual(["obsolete.md", "src/app.ts", "test/app.test.ts"]);
  const evidence = JSON.parse(readFileSync(join(f.state, "evidence/out-of-scope-0.json"), "utf8"));
  expect(evidence).toMatchObject({ candidate: run.candidateSha, outOfScope: extras });
  const prompt = readFileSync(join(f.state, "evidence/arbiter-0.prompt.md"), "utf8");
  expect(prompt).toContain(JSON.stringify(extras));
  expect(prompt).toContain(join(f.state, "evidence/out-of-scope-0.json"));
  expect(readFileSync(join(f.state, "handoff.md"), "utf8")).toContain('"test/app.test.ts"');
}, 120000);

test("a target conflict in a necessary extra caller is repaired on the existing worker branch", async () => {
  const f = fixture("scope-extra-conflict");
  const { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(run.landedSha).toBe(run.candidateSha);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(run.attempt).toBe(1);
  expect(run.outOfScope).toEqual(["test/app.test.ts"]);
  const jobs = run.work!.jobs.filter((job) => job.id === "author");
  expect(jobs.map((job) => job.attempt)).toEqual([0, 1]);
  expect(jobs[1]!.branch).toBe(jobs[0]!.branch);
  expect(readFileSync(join(f.project, "test/app.test.ts"), "utf8")).toContain("// target note");
  expect(JSON.parse(readFileSync(join(f.state, "evidence/out-of-scope-1.json"), "utf8")).outOfScope).toEqual(["test/app.test.ts"]);
}, 120000);

test("target same-line conflict is resolved on the same branch and job", async () => {
  const f = fixture("conflict-line");
  const { result, run, initial } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.id).toBe(initial.id);
  expect(run.phase).toBe("complete");
  expect(run.attempt).toBe(1);
  expect(run.evaluationRevision ?? 0).toBe(0);
  const rounds = run.work!.jobs.filter((job) => job.id === "author");
  expect(rounds.map((job) => job.attempt)).toEqual([0, 1]);
  expect(rounds[1]!.branch).toBe(rounds[0]!.branch);
  expect(rounds[1]!.workspace).toBe(rounds[0]!.workspace);
  const target = git(f.project, "rev-list", "-n", "1", "--grep=^target same line$", run.candidateSha!);
  expect(git(f.project, "merge-base", "--is-ancestor", rounds[0]!.resultCommit!, rounds[1]!.resultCommit!)).toBe("");
  expect(git(f.project, "merge-base", "--is-ancestor", target, rounds[1]!.resultCommit!)).toBe("");
  expect(git(f.project, "merge-base", "--is-ancestor", target, run.candidateSha!)).toBe("");
  expect(run.expectedHead).toBe(target);
  expect(run.landedSha).toBe(run.candidateSha);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(git(f.project, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(readFileSync(join(f.project, "src/app.ts"), "utf8")).toContain('status:"ok"');
  const prompt = readFileSync(join(f.state, "evidence/worker-1-author.prompt.md"), "utf8");
  expect(prompt).toContain("dociągnij cel i rozwiąż konflikt");
  expect(prompt).toContain(`git merge --no-edit ${target}`);
  expect(existsSync(join(f.state, "evidence/worker-0-author.stdout"))).toBe(true);
  expect(existsSync(join(f.state, "evidence/checks-0.json"))).toBe(false);
  expect(existsSync(join(f.state, "evidence/arbiter-0.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.state, "evidence/arbiter-1.json"), "utf8")).candidate).toBe(run.candidateSha);
  expect(run.work!.jobs.some((job) => job.attempt > 1)).toBe(false);
  expect(recordedArgs(f.root).some((args) => args.includes("--ff-only") && args.includes(run.candidateSha!))).toBe(true);
  expectInsulated(f);
  expectSafeArgs(f.root);
}, 240000);

// S-22 useful-numbers (client-app, 2026-10-27): the archive task marked its roadmap row done while the king's plan commit
// changed the next row; the catchup conflict cost two repair rounds of ~17 min. Now the controller merges such rows itself.
test("adjacent roadmap rows and two Done entries merge in catchup without a repair round", async () => {
  const f = fixture("roadmap-rows");
  f.baseSha = commitTarget(f.project, "roadmap.md", "| S-1 | done |\n| S-2 | todo |\n| S-3 | proposed |\n## Done\n", "roadmap");
  const { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect([run.phase, run.attempt]).toEqual(["complete", 0]);
  expect(readFileSync(join(f.project, "roadmap.md"), "utf8")).toBe("| S-1 | done |\n| S-2 | done |\n| S-3 | planning |\n## Done\n- S-2 done\n- S-0 done\n");
  expect(run.work!.jobs.some((job) => job.attempt > 0)).toBe(false);
  expect(existsSync(join(f.state, "evidence/worker-1-author.prompt.md"))).toBe(false);
  expect(run.warnings).toEqual([expect.stringContaining("Konflikt dogonienia w roadmap.md rozwiązał kontroler linia po linii")]);
  expect(JSON.parse(readFileSync(join(f.state, "evidence/arbiter-0.json"), "utf8")).candidate).toBe(run.candidateSha);
  expectSafeArgs(f.root);
}, 240000);

// S-19 task-photo-proof (client-app, 2026-10-27): a catchup conflict in the generated src/db/database.types.ts cost a 14-minute worker round.
// gen.js stands in for `supabase gen types`: types.txt is built from gen/schema/*, so a hand merge of both sides is meaningless.
function generatedFixture(mode: string) {
  const f = fixture(mode);
  mkdirSync(join(f.project, "gen/schema"), { recursive: true });
  writeFileSync(join(f.project, "gen.js"), "const fs=require('node:fs');\nfs.writeFileSync('gen/types.txt','// slot '+process.env.CAISSA_SLOT+'\\n'+fs.readdirSync('gen/schema').sort().map((name)=>fs.readFileSync('gen/schema/'+name,'utf8')).join(''));\n");
  writeFileSync(join(f.project, "gen/schema/base.txt"), "base\n");
  writeFileSync(join(f.project, "gen/types.txt"), "// slot 0\nbase\n");
  git(f.project, "add", "--", "gen.js", "gen");
  f.baseSha = commitTarget(f.project, "gen/types.txt", "// slot 0\nbase\n", "generator");
  setBrief(f, { ...f.brief, outputs: [...f.brief.outputs, "gen"], generated: [{ path: "gen/types.txt", argv: ["bun", "gen.js"] }] });
  return f;
}
const regenerated = "// slot 0\nbase\njob\ntarget\n";

test("a catchup conflict only in a generated file is regenerated by the controller without a worker round", async () => {
  const f = generatedFixture("generated");
  const { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect([run.phase, run.attempt]).toEqual(["complete", 0]);
  expect(readFileSync(join(f.project, "gen/types.txt"), "utf8")).toBe(regenerated);
  expect(readdirSync(join(f.state, "evidence")).some((name) => name.startsWith("worker-1-"))).toBe(false);
  expect(run.warnings).toEqual([expect.stringContaining("plikach generowanych gen/types.txt")]);
  expect(readdirSync(join(f.state, "evidence")).some((name) => /^candidate-\d+(?:-preview-\d+)?(?:-catchup-\d+)?\.json$/.test(name))).toBe(false);
  expect(existsSync(join(f.state, "evidence/regenerate-0-0.stdout"))).toBe(true);
  expect(JSON.parse(readFileSync(join(f.state, "evidence/arbiter-0.json"), "utf8")).candidate).toBe(run.candidateSha);
  expect(git(f.project, "show", "-s", "--format=%P", run.candidateSha!).split(" ")).toHaveLength(2);
  expectSafeArgs(f.root);
}, 240000);

test("K4 one post-PASS catchup reruns the same attempt and a second move blocks", async () => {
  const once = fixture("move-after-pass");
  const caught = await execute(once);
  expectIntegrated(once, caught.result, caught.run);
  expect(caught.run.attempt).toBe(0);
  expect(caught.run.evaluationRevision).toBe(1);
  const first = JSON.parse(readFileSync(join(once.state, "evidence/arbiter-0.json"), "utf8")) as { candidate: string; verdict: string };
  const second = JSON.parse(readFileSync(join(once.state, "evidence/arbiter-0-catchup-1.json"), "utf8")) as { candidate: string; verdict: string };
  expect(first.verdict).toBe("PASS");
  expect(second.verdict).toBe("PASS");
  expect(first.candidate).not.toBe(second.candidate);
  expect(second.candidate).toBe(caught.run.candidateSha!);
  expect(git(once.project, "merge-base", "--is-ancestor", first.candidate, second.candidate)).toBe("");
  const moved = git(once.project, "rev-list", "-n", "1", "--grep=after-pass", caught.run.candidateSha!);
  expect(caught.run.expectedHead).toBe(moved);
  for (const name of ["checks-0.json", "checks-0-catchup-1.json"]) {
    const checks = JSON.parse(readFileSync(join(once.state, "evidence", name), "utf8")) as { exit: number; durationMs?: number }[];
    expect(checks.every((check) => check.exit === 0)).toBe(true);
    expect(checks.every((check) => typeof check.durationMs === "number" && check.durationMs >= 0)).toBe(true);
  }
  expect(existsSync(join(once.state, "evidence/check-0-catchup-1-0.stdout"))).toBe(true);
  expect(JSON.parse(readFileSync(join(once.state, "evidence/setup-checks-0-catchup-1.json"), "utf8")).status).toBe("ready");
  expect(existsSync(join(once.state, "evidence/worker-1-author.stdout"))).toBe(false);
  expect(caught.run.metrics!.stages.catchupMs).toBeGreaterThan(0);

  const twice = fixture("move-twice");
  const blocked = await execute(twice);
  expectBlocked(blocked.result, blocked.run);
  expect(blocked.run.attempt).toBe(0);
  expect(blocked.run.evaluationRevision).toBe(1);
  expect(blocked.run.appliedCommit).toBeUndefined();
  expect(blocked.run.landedSha).toBeUndefined();
  expect(`${blocked.run.problem}\n${readFileSync(join(twice.state, "handoff.md"), "utf8")}`).toMatch(/target-moved/);
  const passed = JSON.parse(readFileSync(join(twice.state, "evidence/arbiter-0.json"), "utf8")) as { candidate: string };
  const recaught = JSON.parse(readFileSync(join(twice.state, "evidence/arbiter-0-catchup-1.json"), "utf8")) as { candidate: string };
  expect(passed.candidate).not.toBe(recaught.candidate);
  expect(recaught.candidate).toBe(blocked.run.candidateSha!);
  const firstMove = git(twice.project, "rev-list", "-n", "1", "--grep=after-pass-1", blocked.run.candidateSha!);
  const secondMove = git(twice.project, "rev-parse", "HEAD");
  expect(git(twice.project, "log", "-1", "--format=%s")).toBe("after-pass-2");
  expect(git(twice.project, "merge-base", "--is-ancestor", firstMove, blocked.run.candidateSha!)).toBe("");
  expect(() => git(twice.project, "merge-base", "--is-ancestor", secondMove, blocked.run.candidateSha!)).toThrow();
  expect(git(twice.project, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(recordedArgs(twice.root).some((args) => args.includes("--ff-only"))).toBe(false);
  expect(existsSync(twice.landLock)).toBe(false);
  expect(existsSync(join(twice.state, "evidence/worker-1-author.stdout"))).toBe(false);
  expectInsulated(twice, blocked.run);
  expectSafeArgs(twice.root);
}, 240000);

test("unrelated target files survive landing", async () => {
  for (const [mode, dirtyAtGo, file] of [["edit", "go-dirty.txt", "go-dirty.txt"], ["dirty-land", undefined, "landing-dirty.txt"]] as const) {
    const f = fixture(mode, { dirtyAtGo });
    const { result, run } = await execute(f);
    expect(result.exit, result.stderr).toBe(0);
    expect(run.phase).toBe("complete");
    expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
    expect(readFileSync(join(f.project, file), "utf8")).toMatch(/dirty/);
    expect(git(f.project, "status", "--porcelain")).toContain(file);
    expectCandidate(f, run);
    expectCleaned(f, run);
    expectInsulated(f);
  }
}, 240000);



test("a player's ignored nested .env inside task outputs is copied but never captured", async () => {
  const f = fixture("nested-env");
  writeFileSync(join(f.project, "src/.env"), "API_KEY=player-secret\n");
  f.brief.outputs = ["src", "obsolete.md"];
  setBrief(f, f.brief);
  const { result, run } = await execute(f);
  expectIntegrated(f, result, run);
  expect(git(f.project, "ls-tree", "-r", "--name-only", run.candidateSha!)).not.toContain("src/.env");
  expect(readFileSync(join(f.project, "src/.env"), "utf8")).toBe("API_KEY=player-secret\n");
}, 120000);

test("worker staging a secret env file is blocked before review", async () => {
  const f = fixture("staged-env"), { result, run } = await execute(f);
  expectBlocked(result, run);
  expect(run.problem).toMatch(/environment|\.env|index/i);
  expect(existsSync(join(f.state, "evidence/arbiter-0.prompt.md"))).toBe(false);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(f.baseSha);
  expect(run.candidateSha).toBeUndefined();
  expect(run.appliedCommit).toBeUndefined();
  expectInsulated(f, run);
}, 120000);

test("setup timeout blocks before models", async () => {
  // A separate OS process exercises the controller's real timeout and process-group termination.
  const f = fixture();
  f.brief.setup = { argv: ["bun", "-e", "console.log(await Bun.file('.env.test').text()); await Bun.sleep(10000)"], timeoutMs: 200 };
  setBrief(f, f.brief);
  const { result, run } = await execute(f);
  expect(result.exit).toBe(1); expect(run.phase).toBe("blocked");
  expect(run.mode).toBe("integrate");
  expect(run.problem).toContain("timeout");
  const evidence = JSON.parse(readFileSync(join(f.state, "evidence/setup-worker.json"), "utf8"));
  expect(evidence.status).toBe("blocked");
  expect(evidence.exit).toBeNull();
  expect(run.modelStarted).not.toBe(true);
  expect(existsSync(join(f.state, "evidence/queen-0.prompt.md"))).toBe(false);
  expect(readFileSync(join(f.project, ".git/config"), "utf8")).toBe(f.config);
  expect(existsSync(join(f.root, "unexpected-install"))).toBe(false);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(f.baseSha);
});

async function interrupted(f: GitDeliveryFixture, stage: Run["phase"]) {
  f.env.STUB_CRASH = stage;
  writeFileSync(join(f.root, "bin/crash-stage"), stage);
  if (stage === "checks") {
    // Q18: a controller killed in checks leaves caissa-check-* until resume, stop or close; a test that abandons the job keeps it in its own root.
    f.env.TMPDIR = join(f.root, "tmp");
    mkdirSync(f.env.TMPDIR);
    f.brief.checks.unshift({ name: "controller interruption", new: true, argv: ["bun", "-e", `import {existsSync,readFileSync,writeFileSync} from 'node:fs'; const state=${JSON.stringify(f.state)}; const run=JSON.parse(readFileSync(state+'/run.json','utf8')); if(run.phase===${JSON.stringify(stage)}&&!existsSync(state+'/crashed')){writeFileSync(state+'/crashed',run.candidateSha);process.kill(run.controller,'SIGKILL')} console.log('checkpoint exercised');`] });
    setBrief(f, f.brief);
  }
  const before = await execute(f);
  expect(before.result.exit, `Controller was not interrupted in ${stage}: ${before.result.stderr}`).not.toBe(0);
  // OS reaping of detached groups cannot be advanced by fake timers; await the dead-group condition.
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      assertProcessesStopped(f.state, before.run.work?.jobs);
      if (existsSync(f.landLock)) for (const line of readFileSync(f.landLock, "utf8").split("\n")) {
        const child = /^child-started ([1-9]\d*)$/.exec(line);
        if (child && processAlive(Number(child[1]))) throw new Error(`Live Git process/group ${child[1]}`);
      }
      break;
    }
    catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("Live") || Date.now() >= deadline) throw error;
      await Bun.sleep(20);
    }
  }
  expect(before.run.phase).toBe(stage);
  expect(before.run.resumePhase).toBe(stage);
  expect(existsSync(join(f.state, "crashed"))).toBe(true);
  return before.run;
}

test("recovery K1 dead controller resumes worker/checks/arbiter without a new ID or merge", async () => {
  for (const stage of ["worker", "checks", "arbiter"] as const) {
    const f = fixture("commit");
    const before = await interrupted(f, stage);
    const integrationPath = before.git!.path;
    const taskPath = before.work!.jobs[0]!.workspace;
    const committed = git(taskPath, "rev-parse", "HEAD");
    const command = JSON.parse((await cli(["status", f.project, "--id", "job"], f.env)).stdout).next as string;
    expect(command).toContain(JSON.stringify(launcher) + " resume ");
    const child = Bun.spawn(["/bin/sh", "-c", command], { env: f.env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, stderr + stdout).toBe(0);
    const queued = JSON.parse(stdout);
    expect(queued.phase).toBe("queued");
    const resumed = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
    const finished = await cli(["_run", f.state, resumed.token, "--recover"], f.env);
    expect(finished.exit, finished.stderr).toBe(0);
    const after: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
    expect(after.id).toBe(before.id); expect(after.attempt).toBe(before.attempt);
    expect(after.git!.path).toBe(integrationPath);
    expect(after.work!.jobs[0]!.workspace).toBe(taskPath);
    expect(after.work!.jobs[0]!.resultCommit).toBe(committed);
    if (before.candidateSha) expect(after.candidateSha).toBe(before.candidateSha);
    expect(after.phase).toBe("complete");
    expect(git(f.project, "rev-parse", "HEAD")).toBe(after.candidateSha!);
    expect(recordedArgs(f.root).filter((args) => args.includes("--ff-only")).length).toBe(1);
    expect(recordedArgs(f.root).filter((args) => args.includes("worktree") && args.includes("add") && args.includes("caissa/job/integration")).length).toBe(1);
    expect(after.claims?.[0]?.token).toBe(before.token);
    expectCleaned(f, after); expectSafeArgs(f.root);
    // Q18: the resumed controller removes the caissa-check-* its SIGKILLed predecessor left in TMPDIR.
    if (stage === "checks") expect(readdirSync(f.env.TMPDIR!)).toEqual([]);
  }
}, 240000);

test("recovery K2 live controller or model refuses resume without replacing claim", async () => {
  const f = fixture("commit");
  const before = await interrupted(f, "checks");
  for (const live of ["controller", "worker"]) {
    const saved = structuredClone(before);
    if (live === "controller") saved.controller = process.pid;
    else saved.work!.jobs[0]!.pid = process.pid;
    writeFileSync(join(f.state, "run.json"), JSON.stringify(saved));
    const response = await cli(["resume", f.project, "--id", "job"], f.env);
    expect(response.exit).toBe(1); expect(response.stderr).toMatch(/live|Live/);
    expect(JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")).token).toBe(before.token);
  }
}, 60000);

test("recovery K3 triage is terminal and --from starts a new ID from its candidate", async () => {
  const f = fixture("commit");
  f.env.STUB_FAIL_UNTIL = "3";
  const execution = await execute(f);
  const saved = execution.run;
  expect(saved.phase).toBe("triage"); expect(saved.attempt).toBe(2);
  const oldState = readFileSync(join(f.state, "run.json"), "utf8");
  const response = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(response.exit).toBe(1); expect(response.stderr).toContain("triage");
  const from = ["deliver", f.project, "--id", "next", "--from", "job", "--brief", join(f.root, "brief.json"), "--models", join(f.root, "models.json"), "--go", "new explicit decision"];
  const launched = await cli(from, f.env);
  expect(launched.exit, launched.stderr).toBe(0);
  const next = JSON.parse(readFileSync(join(f.project, ".git/caissa/next/run.json"), "utf8")) as Run;
  expect(next.id).toBe("next"); expect(next.attempt).toBe(0);
  expect(next.gitBase?.baseSha).toBe(saved.candidateSha!);
  expect(next.predecessor).toBe("job");
  const nextState = join(f.project, ".git/caissa/next");
  const completed = await cli(["_run", nextState, next.token], { ...f.env, STUB_STATE: nextState, STUB_FAIL_UNTIL: "0" });
  const successor: Run = JSON.parse(readFileSync(join(nextState, "run.json"), "utf8"));
  if (successor.git) workspaces.push(successor.git.path);
  for (const job of successor.work?.jobs ?? []) if (job.workspace) workspaces.push(job.workspace);
  workspaces.push(...successor.checkouts ?? []);
  expect(completed.exit, completed.stderr).toBe(0);
  expect(successor.phase).toBe("complete"); expect(successor.attempt).toBe(0);
  expect(successor.git?.baseSha).toBe(saved.candidateSha!);
  expect(git(f.project, "merge-base", "--is-ancestor", saved.candidateSha!, successor.candidateSha!)).toBe("");
  expect(readFileSync(join(f.state, "run.json"), "utf8")).toBe(oldState);
}, 60000);

test("recovery preserves WIP on the same worker branch and never resets correction attempt 2", async () => {
  for (const correction of [false, true]) {
    const f = fixture(correction ? "commit" : "edit");
    if (correction) { f.env.STUB_FAIL_UNTIL = "2"; f.env.STUB_CRASH_ATTEMPT = "2"; }
    const before = await interrupted(f, "worker");
    expect(before.attempt).toBe(correction ? 2 : 0);
    const active = before.work!.jobs.find((job) => job.attempt === before.attempt)!;
    expect(readFileSync(join(active.workspace, "src/app.ts"), "utf8")).toContain('app.get("/health"');
    const result = await cli(["resume", f.project, "--id", "job"], f.env);
    expect(result.exit, result.stderr).toBe(0);
    const after: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
    expect(after.phase).toBe("complete"); expect(after.attempt).toBe(before.attempt);
    expect(after.work!.jobs.filter((job) => job.attempt === before.attempt).map((job) => job.workspace)).toEqual([active.workspace]);
    expect(readFileSync(join(f.project, "src/app.ts"), "utf8").match(/app\.get\("\/health"/g)?.length).toBe(1);
    expect(recordedArgs(f.root).filter((args) => args.includes("--ff-only")).length).toBe(1);
  }
}, 120000);

test("recovery keeps a completed parent commit and resumes only the dependent WIP", async () => {
  const f = fixture("recovery-dag");
  f.brief.outputs.push("docs/recovery.md");
  f.brief.checks.push({ name: "recovered note", argv: ["bun", "-e", "if(await Bun.file('docs/recovery.md').text()!=='preserved WIP; finished')throw Error('note incomplete')"] });
  setBrief(f, f.brief);
  const before = await interrupted(f, "worker");
  const parent = before.work!.jobs.find((job) => job.id === "author")!;
  const note = before.work!.jobs.find((job) => job.id === "note")!;
  expect(parent.phase).toBe("complete"); expect(note.phase).toBe("running");
  const response = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(response.exit, response.stderr).toBe(0);
  const after: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(after.phase).toBe("complete");
  expect(after.work!.jobs.find((job) => job.id === "author")).toEqual(parent);
  expect(after.work!.jobs.find((job) => job.id === "note")!.workspace).toBe(note.workspace);
  expect(readFileSync(join(f.project, "docs/recovery.md"), "utf8")).toBe("preserved WIP; finished");
  expect(git(f.project, "merge-base", "--is-ancestor", parent.resultCommit!, after.candidateSha!)).toBe("");
  expect(after.work!.jobs.map((job) => job.id)).toEqual(["author", "note"]);
}, 120000);

test("unresolved target conflict stops at the correction budget and --from adopts the worker result", async () => {
  const f = fixture("conflict-unresolved");
  const { result, run } = await execute(f);
  expect(result.exit).toBe(1);
  expect(run.phase).toBe("triage");
  expect(run.attempt).toBe(2);
  expect(run.requiresDecision).toBe(true);
  expect(run.reason).toBe("triage");
  expect(run.problem).toMatch(/unresolved|target conflict/i);
  expect(run.work!.jobs.some((job) => job.attempt > 2)).toBe(false);
  expect(existsSync(join(f.state, "evidence/worker-3-author.stdout"))).toBe(false);
  const repair = run.work!.jobs.find((job) => job.id === "author" && job.attempt === 2)!;
  expect(repair.problem).toContain("unresolved-merge:");
  expect(repair.problem).toContain("src/app.ts");
  expect(mergeHeadOf(repair.workspace)).toMatch(/^[0-9a-f]{40}$/);
  expect(readFileSync(join(repair.workspace, "src/app.ts"), "utf8")).toContain("<<<<<<<");
  const tip = run.work!.jobs.find((job) => job.id === "author" && job.attempt === 0 && job.resultCommit)!;
  expect(run.adoptedSha).toMatch(/^[0-9a-f]{40}$/);
  expect(run.adoptedSha).toBe(tip.resultCommit!);
  expect(run.adoptedSha).not.toBe(f.baseSha);
  expect(git(f.project, "merge-base", "--is-ancestor", tip.resultCommit!, run.adoptedSha!)).toBe("");
  expect(git(f.project, "merge-base", "--is-ancestor", f.baseSha, run.adoptedSha!)).toBe("");
  expect(git(run.git!.path, "status", "--porcelain")).toBe("");
  expect(git(run.git!.path, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(run.landedSha).toBeUndefined();
  expect(recordedArgs(f.root).some((args) => args.includes("--ff-only"))).toBe(false);
  const resumed = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(resumed.exit).toBe(1);
  const command = readFileSync(join(f.state, "handoff.md"), "utf8").split("\n").find(line => line.startsWith("Co zrobić: "))!.replace(/^Co zrobić: /, "");
  expect(command).toContain("--from job");
  expect(command).not.toContain(" resume ");
  // The king asks the player and puts the player's words in place of the prompt.
  const child = Bun.spawn(["/bin/sh", "-c", command.replace(askPlayer, "zmieniony brief, jedziemy")], { env: f.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr + stdout).toBe(0);
  const queued: Run = JSON.parse(readFileSync(join(f.project, ".git/caissa/job-revised/run.json"), "utf8"));
  expect(queued.id).toBe("job-revised");
  expect(queued.predecessor).toBe("job");
  expect(queued.gitBase!.baseSha).toBe(run.adoptedSha!);
  expect(queued.gitBase!.baseSha).not.toBe(f.baseSha);
  const inputs = readFileSync(join(f.project, ".git/caissa/job-revised/approved/inputs/src/app.ts"), "utf8");
  const adopted = Bun.spawnSync(["git", "-C", f.project, "show", `${run.adoptedSha}:src/app.ts`], { stdout: "pipe", stderr: "pipe" });
  expect(adopted.exitCode, adopted.stderr.toString()).toBe(0);
  expect(inputs).toBe(adopted.stdout.toString());
  expect(inputs).not.toMatch(/<<<<<<<|>>>>>>>/);
  expect(JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")).phase).toBe("triage");
}, 240000);

test("resume keeps an open target merge on the same branch and finishes the same job", async () => {
  const f = fixture("conflict-line");
  f.env.STUB_CRASH_ATTEMPT = "1";
  const before = await interrupted(f, "worker");
  const repair = before.work!.jobs.find((job) => job.id === "author" && job.attempt === 1)!;
  const first = before.work!.jobs.find((job) => job.id === "author" && job.attempt === 0)!;
  expect(repair.branch).toBe(first.branch);
  expect(repair.workspace).toBe(first.workspace);
  const open = mergeHeadOf(repair.workspace);
  expect(open).toMatch(/^[0-9a-f]{40}$/);
  expect(git(f.project, "merge-base", "--is-ancestor", first.resultCommit!, git(repair.workspace, "rev-parse", "HEAD"))).toBe("");
  const ownLock = git(repair.workspace, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  writeFileSync(ownLock, "stale repair lock\n");
  const response = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(response.exit, response.stderr).toBe(0);
  const after: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(after.id).toBe(before.id);
  expect(after.phase).toBe("complete");
  expect(after.work!.jobs.find((job) => job.id === "author" && job.attempt === 1)!.branch).toBe(first.branch);
  expect(git(f.project, "merge-base", "--is-ancestor", open!, after.candidateSha!)).toBe("");
  expect(git(f.project, "rev-parse", "HEAD")).toBe(after.candidateSha!);
}, 240000);

test("two owners repair a target conflict on one existing branch without dropping the other result", async () => {
  const f = fixture("conflict-owners");
  f.brief.outputs = ["src/app.ts", "obsolete.md", "docs/note.md"];
  f.brief.checks.push({ name: "note", argv: ["bun", "-e", "if(!(await Bun.file('docs/note.md').text()).includes('worker note')) throw Error('note missing')"] });
  setBrief(f, f.brief);
  const { result, run, initial } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.id).toBe(initial.id);
  expect(run.phase).toBe("complete");
  expect(run.attempt).toBe(1);
  const authors = run.work!.jobs.filter((job) => job.id === "author");
  const notes = run.work!.jobs.filter((job) => job.id === "note");
  expect(authors.map((job) => job.attempt)).toEqual([0, 1]);
  expect(notes.map((job) => job.attempt)).toEqual([0, 1]);
  expect(authors[1]!.branch).toBe(authors[0]!.branch);
  expect(notes[1]!.phase).toBe("complete");
  expect(notes[1]!.resultCommit).toBe(notes[0]!.resultCommit);
  expect(existsSync(join(f.state, "evidence/worker-1-note.stdout"))).toBe(false);
  expect(existsSync(join(f.state, "evidence/worker-1-author.prompt.md"))).toBe(true);
  expect(readFileSync(join(f.state, "evidence/worker-1-author.prompt.md"), "utf8")).toContain("dociągnij cel i rozwiąż konflikt");
  expect(git(f.project, "merge-base", "--is-ancestor", notes[0]!.resultCommit!, run.candidateSha!)).toBe("");
  expect(git(f.project, "merge-base", "--is-ancestor", authors[0]!.resultCommit!, run.candidateSha!)).toBe("");
  expect(git(f.project, "show", `${run.candidateSha}:docs/note.md`)).toContain("worker note");
  expect(git(f.project, "show", `${run.candidateSha}:src/app.ts`)).toContain('status:"ok"');
  expect(readFileSync(join(f.project, "docs/note.md"), "utf8")).toContain("worker note");
  expect(run.targetConflict).toBeUndefined();
}, 240000);
function mergeHeadOf(cwd: string): string | undefined {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return undefined;
  const sha = result.stdout.toString().trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}
function execLog(root: string): { cwd: string; args: string[] }[] {
  const log = join(root, "bin/git-exec.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { cwd: string; args: string[] });
}
async function awaitStopped(f: GitDeliveryFixture, run: Run) {
  // OS reaping of a killed controller cannot be advanced by fake timers; wait until the recorded PIDs are dead.
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      assertProcessesStopped(f.state, run.work?.jobs);
      if (existsSync(f.landLock)) for (const line of readFileSync(f.landLock, "utf8").split("\n")) {
        const child = /^child-started ([1-9]\d*)$/.exec(line);
        if (child && processAlive(Number(child[1]))) throw new Error(`Live Git process/group ${child[1]}`);
      }
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("Live") || Date.now() >= deadline) throw error;
      await Bun.sleep(20);
    }
  }
}
async function crashRun(f: GitDeliveryFixture, stage: string) {
  writeFileSync(join(f.root, "bin/crash-stage"), stage);
  const before = await execute(f);
  expect(before.result.exit, before.result.stderr).not.toBe(0);
  await awaitStopped(f, before.run);
  expect(existsSync(join(f.state, "crashed"))).toBe(true);
  expect(before.run.resumePhase).toBe(before.run.phase);
  return before.run;
}
function plantForeignMerge(dir: string): string {
  mkdirSync(dir);
  const init = Bun.spawnSync(["/usr/bin/git", "init", "-b", "main", dir], { stdout: "pipe", stderr: "pipe" });
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=Foreign", "-c", "user.email=foreign@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  git(dir, "checkout", "-b", "side");
  writeFileSync(join(dir, "b.txt"), "b\n");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=Foreign", "-c", "user.email=foreign@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "side");
  git(dir, "checkout", "main");
  const merge = Bun.spawnSync(["/usr/bin/git", "-C", dir, "-c", "user.name=Foreign", "-c", "user.email=foreign@example.invalid", "merge", "--no-commit", "--no-ff", "side"], { stdout: "pipe", stderr: "pipe" });
  expect(merge.exitCode, merge.stderr.toString()).toBe(0);
  const sha = mergeHeadOf(dir);
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  return sha!;
}
function evidenceSnapshot(state: string, prefix: string): Map<string, string> {
  const directory = join(state, "evidence");
  const saved = new Map<string, string>();
  if (!existsSync(directory)) return saved;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (name.startsWith(prefix) && lstatSync(path).isFile()) saved.set(name, readFileSync(path, "utf8"));
  }
  return saved;
}
function expectEvidenceUnchanged(state: string, saved: Map<string, string>) {
  for (const [name, text] of saved) expect(readFileSync(join(state, "evidence", name), "utf8"), name).toBe(text);
}
async function expectGitInspection(f: GitDeliveryFixture, problem: RegExp) {
  const command = `git -C ${JSON.stringify(f.project)} status --short`;
  const run: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(run.phase).toBe("blocked");
  expect(run.resumePhase).toBe("land");
  expect(run.problem).toMatch(problem);
  const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
  expect(handoff).toContain(command);
  expect(handoff).toContain(run.id);
  const status = await cli(["status", f.project, "--id", "job"], f.env);
  const body = JSON.parse(status.stdout) as { next?: string; reconciliation?: string; id: string };
  expect(body.id).toBe(run.id);
  expect(body.next).toBe(command);
  expect(body.reconciliation).toBe(command);
  const inspected = Bun.spawnSync(["/usr/bin/git", "-C", f.project, "status", "--short"], { stdout: "pipe", stderr: "pipe" });
  return { run, command, inspected: `${inspected.stdout}${inspected.stderr}` };
}
function ownAborts(root: string, forbidden: string[]) {
  const blocked = forbidden.map((path) => realpathSync(path));
  return execLog(root).filter((row) => row.args.includes("merge") && row.args.includes("--abort")).filter((row) => {
    const flag = row.args.indexOf("-C");
    const path = flag >= 0 ? row.args[flag + 1]! : row.cwd;
    const at = existsSync(path) ? realpathSync(path) : resolve(path);
    expect(blocked.includes(at), at).toBe(false);
    return true;
  });
}
async function recoverUnfinishedMerge(mode: "merge-integration" | "merge-ancestor") {
  const f = fixture(mode);
  if (mode === "merge-integration") f.brief.outputs.push("docs/side.md");
  if (mode === "merge-ancestor") f.brief.outputs.push("docs/left.md", "docs/right.md", "docs/join.md");
  setBrief(f, f.brief);
  const before = await crashRun(f, mode);
  const expectedPhase = mode === "merge-ancestor" ? "worker" : "integration";
  expect(before.phase).toBe(expectedPhase);
  expect(before.resumePhase).toBe(expectedPhase);
  expect(before.attempt).toBe(0);
  expect(before.id).toBe("job");
  const integration = before.git!.path;
  const author = before.work!.jobs.find((job) => job.id === "author" && job.attempt === 0)!;
  const workers = evidenceSnapshot(f.state, "worker-");
  const foreign = join(f.root, "foreign-merge");
  const foreignMerge = plantForeignMerge(foreign);
  let playerMerge: string | undefined;
  let playerRef = "";
  if (mode === "merge-integration") {
    const side = before.work!.jobs.find((job) => job.id === "side")!;
    expect(side.resultCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(mergeHeadOf(integration)).toBe(side.resultCommit);
    expect(git(integration, "rev-parse", "HEAD")).toBe(author.resultCommit!);
    git(f.project, "checkout", "-b", "player-wip");
    writeFileSync(join(f.project, "player-wip.txt"), "player wip\n");
    git(f.project, "add", "--", "player-wip.txt");
    git(f.project, "-c", "user.name=Player", "-c", "user.email=player@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "player wip");
    git(f.project, "checkout", "main");
    playerRef = git(f.project, "rev-parse", "refs/heads/main");
    const planted = Bun.spawnSync(["/usr/bin/git", "-C", f.project, "-c", "user.name=Player", "-c", "user.email=player@example.invalid", "merge", "--no-commit", "--no-ff", "player-wip"], { stdout: "pipe", stderr: "pipe" });
    expect(planted.exitCode, planted.stderr.toString()).toBe(0);
    playerMerge = mergeHeadOf(f.project);
    expect(playerMerge).toMatch(/^[0-9a-f]{40}$/);
  } else {
    const left = before.work!.jobs.find((job) => job.id === "left")!;
    const joinTask = before.work!.jobs.find((job) => job.id === "join")!;
    expect(left.phase).toBe("complete");
    expect(author.phase).toBe("complete");
    expect(joinTask.resultCommit).toBeUndefined();
    expect(existsSync(join(f.state, "evidence/worker-0-join.prompt.md"))).toBe(false);
    expect(mergeHeadOf(joinTask.workspace)).toBe(left.resultCommit);
    expect(git(joinTask.workspace, "rev-parse", "HEAD")).toBe(author.resultCommit!);
  }
  const commits = before.work!.jobs.filter((job) => job.resultCommit).map((job) => ({ id: job.id, commit: job.resultCommit!, workspace: job.workspace }));
  const first = await cli(["resume", f.project, "--id", "job"], f.env);
  const resumed: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(resumed.id).toBe(before.id);
  expect(resumed.attempt).toBe(before.attempt);
  expect(resumed.git!.path).toBe(integration);
  expect(mergeHeadOf(foreign)).toBe(foreignMerge);
  expect(ownAborts(f.root, [f.project, foreign]).length).toBeGreaterThan(0);
  expectEvidenceUnchanged(f.state, workers);
  for (const saved of commits) {
    const job = resumed.work!.jobs.find((item) => item.id === saved.id && item.attempt === before.attempt)!;
    expect(job.resultCommit).toBe(saved.commit);
    expect(job.workspace).toBe(saved.workspace);
  }
  if (mode === "merge-integration") {
    expect(first.exit).toBe(1);
    expect(resumed.phase).toBe("blocked");
    expect(resumed.problem).toMatch(/^target-busy: MERGE_HEAD/);
    expect(mergeHeadOf(f.project)).toBe(playerMerge);
    expect(git(f.project, "rev-parse", "refs/heads/main")).toBe(playerRef);
    expect(mergeHeadOf(integration)).toBeUndefined();
    await expectGitInspection(f, /^target-busy: MERGE_HEAD/);
    const landed = new Map([...evidenceSnapshot(f.state, "checks-"), ...evidenceSnapshot(f.state, "arbiter-")]);
    expect(landed.size).toBeGreaterThan(0);
    expect(mergeHeadOf(f.project)).toBe(playerMerge);
    const playerAbort = Bun.spawnSync(["/usr/bin/git", "-C", f.project, "merge", "--abort"], { stdout: "pipe", stderr: "pipe" });
    expect(playerAbort.exitCode, playerAbort.stderr.toString()).toBe(0);
    expect(mergeHeadOf(f.project)).toBeUndefined();
    const second = await cli(["resume", f.project, "--id", "job"], f.env);
    expect(second.exit, second.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")).candidateSha).toBe(resumed.candidateSha);
    expectEvidenceUnchanged(f.state, landed);
  } else {
    expect(first.exit, first.stderr).toBe(0);
  }
  const after: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  expect(after.phase).toBe("complete");
  expect(after.id).toBe(before.id);
  expect(after.attempt).toBe(0);
  expect(after.git!.path).toBe(integration);
  expect(after.resumePhase).toBe("complete");
  expect(mergeHeadOf(foreign)).toBe(foreignMerge);
  expectEvidenceUnchanged(f.state, workers);
  for (const saved of commits) expect(after.work!.jobs.find((job) => job.id === saved.id)!.resultCommit).toBe(saved.commit);
  if (mode === "merge-ancestor") {
    expect(existsSync(join(f.state, "evidence/worker-0-join.stdout"))).toBe(true);
    expect(readFileSync(join(f.project, "docs/join.md"), "utf8")).toContain("joined note");
  }
  if (mode === "merge-integration") expect(readFileSync(join(f.project, "docs/side.md"), "utf8")).toContain("side note");
  expect(execLog(f.root).filter((row) => row.args.includes("--ff-only")).length).toBe(1);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(after.candidateSha!);
  expectIntegrated(f, { exit: 0, stderr: "" }, after);
  return { id: after.id, attempt: after.attempt, candidateSha: after.candidateSha!, worktree: integration };
}

test("round1 resume aborts only an unfinished non-FF merge on integration and a task", async () => {
  for (const mode of ["merge-integration", "merge-ancestor"] as const) await recoverUnfinishedMerge(mode);
}, 480000);

test("round1 resume refuses a job without resumePhase and preserves claims", async () => {
  const f = fixture("commit");
  const before = await interrupted(f, "checks");
  expect(before.resumePhase).toBe("checks");
  const original = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")) as Run;
  const active = { ...original };
  delete active.resumePhase;
  const activeText = JSON.stringify(active);
  writeFileSync(join(f.state, "run.json"), activeText);
  const activeRefusal = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(activeRefusal.exit).toBe(1);
  expect(activeRefusal.stderr).toMatch(/resumePhase/);
  expect(readFileSync(join(f.state, "run.json"), "utf8")).toBe(activeText);
  const activeStatus = await cli(["status", f.project, "--id", "job"], f.env);
  expect(JSON.parse(activeStatus.stdout).phase).toBe("checks");
  expect(JSON.parse(activeStatus.stdout).id).toBe(before.id);
  expect(readFileSync(join(f.state, "run.json"), "utf8")).toBe(activeText);
  const blocked = { ...original, phase: "blocked" as const };
  delete blocked.resumePhase;
  const blockedText = JSON.stringify(blocked);
  writeFileSync(join(f.state, "run.json"), blockedText);
  const blockedRefusal = await cli(["resume", f.project, "--id", "job"], f.env);
  expect(blockedRefusal.exit).toBe(1);
  expect(blockedRefusal.stderr).toMatch(/resumePhase/);
  expect(readFileSync(join(f.state, "run.json"), "utf8")).toBe(blockedText);
  const blockedRun = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")) as Run;
  expect(blockedRun.phase).toBe("blocked");
  expect(blockedRun.token).toBe(original.token);
  expect(blockedRun.claims ?? []).toEqual(original.claims ?? []);
  expect(blockedRun.attempt).toBe(original.attempt);
  const blockedStatus = await cli(["status", f.project, "--id", "job"], f.env);
  expect(JSON.parse(blockedStatus.stdout).id).toBe(before.id);
  expect(JSON.parse(blockedStatus.stdout).phase).toBe("blocked");
  expect(readFileSync(join(f.state, "run.json"), "utf8")).toBe(blockedText);
}, 180000);


test("opus K1/K3: examples, external symlink and worker artifacts do not alter prompts or land outside outputs", async () => {
  const f = fixture("opus-contract", { dirtyAtGo: "player-note.txt" });
  writeFileSync(join(f.project, ".env.example"), "DB_DATABASE=laravel\nSESSION_DRIVER=database\n");
  writeFileSync(join(f.project, ".env"), "API_KEY=opus-secret-7281\n");
  symlinkSync(f.root, join(f.project, "external-link"));
  git(f.project, "add", "-f", ".env.example");
  git(f.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "track safe example");
  f.baseSha = git(f.project, "rev-parse", "HEAD");
  // A proposal packet never carries `.env*`, so the example input reaches deliver only as the brief of a successor.
  expect((await cli(f.launch, f.env)).exit).toBe(0);
  const predecessorPath = join(f.state, "run.json");
  writeFileSync(predecessorPath, JSON.stringify({ ...JSON.parse(readFileSync(predecessorPath, "utf8")), phase: "blocked" }));
  f.brief.inputs.push(".env.example");
  writeFileSync(join(f.root, "brief.json"), JSON.stringify(f.brief));
  const next = join(f.project, ".git/caissa/next");
  const successor = { ...f, state: next, env: { ...f.env, STUB_STATE: next } };
  const dispatched = await cli(["deliver", f.project, "--id", "next", "--from", "job", "--brief", join(f.root, "brief.json"), "--models", join(f.root, "models.json"), "--go", "approved fixture job"], f.env);
  expect(dispatched.exit, dispatched.stderr).toBe(0);
  expect(dispatched.stderr).toContain("player-note.txt");
  const initial: Run = JSON.parse(readFileSync(join(successor.state, "run.json"), "utf8"));
  const result = await cli(["_run", successor.state, initial.token], successor.env);
  const run: Run = JSON.parse(readFileSync(join(successor.state, "run.json"), "utf8"));
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  expect(git(f.project, "diff", "--name-only", f.baseSha, run.candidateSha!).split("\n").sort()).toEqual(["obsolete.md", "src/app.ts"]);
  expect(readFileSync(join(f.project, "player-note.txt"), "utf8")).toBe("dirty at go\n");
  expect(allText(successor.state)).not.toContain("[redacted]");
  expect(readFileSync(join(successor.state, "allocation/plan.json"), "utf8")).toContain("laravel database");
  const workerLog = readFileSync(join(successor.state, "evidence/worker-0-author.stderr"), "utf8");
  expect(workerLog).toContain("API_KEY=opus-secret-7281");
  for (const path of [run.git!.path, ...run.checkouts ?? [], ...run.work!.jobs.map((job) => job.workspace)]) expect(path.split("/")).not.toContain(".git");
  const handoff = readFileSync(join(successor.state, "handoff.md"), "utf8");
  expect(handoff).toContain("✓ http:");
  expect(handoff).toContain("## Szczegóły");
  const command = handoff.split("\n").find(line => line.startsWith("Co zrobić: "))!.replace(/^Co zrobić: /, "");
  const child = Bun.spawn(["/bin/sh", "-c", command], { env: successor.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr).toBe(0);
  expect(JSON.parse(stdout).phase).toBe("complete");
}, 120000);

test("ui-fixes-4: the controller assigns approved scripts/verify before saving the queen plan", async () => {
  const f = fixture("queen-unassigned-verify");
  f.brief.outputs.push("scripts/verify");
  setBrief(f, f.brief);
  const { result, run } = await execute(f);
  expectIntegrated(f, result, run);
  const plan = JSON.parse(readFileSync(join(f.state, "allocation/plan.json"), "utf8")) as { tasks: { id: string; outputs: string[] }[] };
  expect(plan.tasks.filter((task) => task.outputs.includes("scripts/verify")).map((task) => task.id)).toEqual(["author"]);
  expect(run.warnings).toContain("Kontroler przydzielił zatwierdzone wyjście scripts/verify zadaniu author.");
}, 240000);

test("opus K2: malformed worker reports and one validation retry reach real checks", async () => {
  for (const mode of ["worker-malformed", "queen-invalid"]) {
    const f = fixture(mode), { result, run } = await execute(f);
    expectIntegrated(f, result, run);
    expect(evidenceText(f.state, "check-0-")).toContain("HTTP /health 200 ok");
    if (mode === "queen-invalid") {
      expect(readFileSync(join(f.state, "queen-attempts"), "utf8")).toBe("2");
      const first = readFileSync(join(f.state, "evidence/queen-0.prompt.md"), "utf8").trimEnd();
      const retry = readFileSync(join(f.state, "evidence/queen-0-retry.prompt.md"), "utf8").trimEnd();
      const feedback = retry.indexOf("Your previous response failed validation:");
      expect(feedback).toBeGreaterThanOrEqual(0);
      expect(feedback).toBeLessThan(retry.lastIndexOf("\nReturn ONLY"));
      expect(JSON.parse(retry.split("\n").at(-1)!)).toEqual(JSON.parse(first.split("\n").at(-1)!));
    }
  }
  const exhausted = fixture("queen-invalid-always"), blocked = await execute(exhausted);
  expectBlocked(blocked.result, blocked.run);
  expect(readFileSync(join(exhausted.state, "queen-attempts"), "utf8")).toBe("2");
  expect(git(exhausted.project, "rev-parse", "HEAD")).toBe(exhausted.baseSha);
}, 240000);

test("opus B8: explicit refusals require a changed brief and working deliver --from, not replay", async () => {
  for (const mode of ["queen-refusal", "worker-refusal-commit"]) {
    const f = fixture(mode), { result, run } = await execute(f);
    expectBlocked(result, run);
    expect(run.requiresDecision).toBe(true);
    const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
    const command = handoff.split("\n").find(line => line.startsWith("Co zrobić: "))!.replace(/^Co zrobić: /, "");
    expect(command).toContain("--from job");
    expect((await cli(["resume", f.project, "--id", "job"], f.env)).exit).toBe(1);
    if (mode === "queen-refusal") commitTarget(f.project, "target-moved.txt", "unrelated new target commit\n", "target moved after refusal");
    f.brief.context += "; domain decision supplied";
    setBrief(f, f.brief);
    const child = Bun.spawn(["/bin/sh", "-c", command.replace(askPlayer, "zmieniony brief, jedziemy")], { env: { ...f.env, STUB_MODE: "edit" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, stderr).toBe(0);
    expect(JSON.parse(stdout).id).toBe("job-revised");
    const nextState = join(f.project, ".git/caissa/job-revised");
    const queued: Run = JSON.parse(readFileSync(join(nextState, "run.json"), "utf8"));
    expect(queued.gitBase!.baseSha).toBe(run.gitBase!.baseSha);
    const completed = await cli(["_run", nextState, queued.token], { ...f.env, STUB_MODE: "edit", STUB_STATE: nextState });
    expect(completed.exit, completed.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(nextState, "run.json"), "utf8")).phase).toBe("complete");
    if (mode === "queen-refusal") expect(readFileSync(join(f.project, "target-moved.txt"), "utf8")).toContain("unrelated new target commit");
    expect(JSON.parse(readFileSync(join(f.state, "run.json"), "utf8")).phase).toBe("blocked");
  }
}, 120000);

test("T490 a second move that only touches Markdown the candidate did not change lands the evaluated PASS", async () => {
  const f = fixture("move-twice-docs");
  const { result, run } = await execute(f);
  expectIntegrated(f, result, run);
  expect(run.attempt).toBe(0);
  expect(run.evaluationRevision).toBe(1);
  expect(existsSync(join(f.state, "evidence/arbiter-0-catchup-2.json"))).toBe(false);
  const evaluated = JSON.parse(readFileSync(join(f.state, "evidence/arbiter-0-catchup-1.json"), "utf8")) as { candidate: string };
  expect(evaluated.candidate).not.toBe(run.candidateSha);
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.landedSha!);
  expect(git(f.project, "merge-base", "--is-ancestor", evaluated.candidate, run.landedSha!)).toBe("");
  expect(existsSync(join(f.project, "after-pass-2.md"))).toBe(true);
  expect(run.warnings!.join("\n")).toContain("tylko w plikach .md");
}, 240000);

test("jasne wyjscia: repeated target movement and failed catchup require a new decision without replay", async () => {
  for (const mode of ["move-twice", "move-after-pass"]) {
    const f = fixture(mode);
    if (mode === "move-after-pass") {
      f.brief.checks.push({ name: "catchup fails", new: true, argv: ["bun", "-e", `import {existsSync} from 'node:fs'; process.exit(existsSync(${JSON.stringify(join(f.project, "after-pass.txt"))}) ? 1 : 0)`] });
      setBrief(f, f.brief);
    }
    const { run } = await execute(f);
    expect(run.phase).toBe("blocked");
    expect(run.requiresDecision).toBe(true);
    expect(run.reason).toBe(mode === "move-twice" ? "target-moved" : "catchup-checks-failed");
    const prior = evidenceSnapshot(f.state, "arbiter-");
    const before = git(f.project, "rev-parse", "HEAD");
    const resumed = await cli(["resume", f.project, "--id", "job"], f.env);
    expect(resumed.exit).toBe(1);
    expect(resumed.stderr).toContain("--from job");
    expectEvidenceUnchanged(f.state, prior);
    expect(git(f.project, "rev-parse", "HEAD")).toBe(before);
    const status = JSON.parse((await cli(["status", f.project, "--id", "job"], f.env)).stdout);
    expect(status.next).toContain("--from job");
    expect(status.failure.message).toContain(run.reason);
    if (mode !== "move-after-pass") continue;
    // The red catchup check had no arbiter; the earlier PASS in arbiter-0.json must not reach the successor.
    expect(existsSync(join(f.state, "evidence/arbiter-0-catchup-1.json"))).toBe(false);
    expect(readFileSync(join(f.state, "handoff.md"), "utf8")).toContain("Ocena kandydata: bez arbitra, czerwony check: catchup fails (exit 1).");
    const from = await cli(["deliver", f.project, "--id", "next", "--from", "job", "--brief", join(f.root, "brief.json"), "--models", join(f.root, "models.json"), "--go", "new decision"], f.env);
    expect(from.exit, from.stderr).toBe(0);
    const successor: Run = JSON.parse(readFileSync(join(f.project, ".git/caissa/next/run.json"), "utf8"));
    expect(successor.correction).toContain("Its last round had no arbiter: red checks catchup fails (exit 1).");
    expect(successor.correction).not.toContain("PASS");
  }
}, 180000);

test("jasne wyjscia: cleanup cannot undo a landed complete result and handoff", async () => {
  const f = fixture("cleanup-failure");
  writeFileSync(join(f.root, "bin/cleanup-fail"), "inject once the controller has landed");
  const { result, run } = await execute(f);
  expect(result.exit, result.stderr).toBe(0);
  expect(run.phase).toBe("complete");
  expect(git(f.project, "rev-parse", "HEAD")).toBe(run.candidateSha!);
  const observed = JSON.parse(readFileSync(join(f.root, "bin/cleanup-observed.json"), "utf8"));
  expect(observed.phase).toBe("complete");
  expect(observed.handoff).toContain("GOTOWE");
  const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
  expect(handoff).toContain("Ostrzeżenie:");
  expect(handoff).toContain("injected cleanup failure");
  expect(handoff).not.toContain("git revert");
  expect(run.warnings?.[0]).toContain("sprzątanie");
  expect(run.closed).toBe(true);
  const paneCalls = readFileSync(join(f.root, "bin/herdr-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  expect(paneCalls.some((args) => args[0] === "pane" && args[1] === "close" && args[2] === run.pane)).toBe(true);
}, 90000);

test("jasne wyjscia: a secondary handoff failure preserves the original packet exception", async () => {
  const f = fixture();
  const launched = await cli(f.launch, f.env);
  expect(launched.exit, launched.stderr).toBe(0);
  const saved: Run = JSON.parse(readFileSync(join(f.state, "run.json"), "utf8"));
  writeFileSync(join(f.state, "approved/inputs/src/app.ts"), "changed packet");
  mkdirSync(join(f.state, "handoff.md"));
  const result = await cli(["_run", f.state, saved.token], f.env);
  expect(result.exit).toBe(1);
  const failure = JSON.parse(readFileSync(join(f.state, "failure.json"), "utf8"));
  expect(failure.message).toContain("Approved packet changed");
  expect(failure.stack).toContain("assertPacket");
  const body = JSON.parse((await cli(["status", f.project, "--id", "job"], f.env)).stdout);
  expect(body.failure.message).toBe(failure.message);
  expect(body.phase).toBe("blocked");
}, 30000);

test("porzadki: stopped controller reports live workers or invalid state without a status loop", async () => {
  const f = fixture("commit");
  const saved = await interrupted(f, "checks");
  const job = saved.work!.jobs[0]!;
  job.pid = process.pid;
  job.phase = "running";
  writeFileSync(join(f.state, "run.json"), JSON.stringify(saved));
  const live = JSON.parse((await cli(["status", f.project, "--id", "job"], f.env)).stdout);
  expect(live.controller).toBe("stopped");
  expect(live.instruction).toContain("procesy joba");
  expect(live.next).toBe("ps -ax -o pid=,command=");
  const processes = Bun.spawnSync(["/bin/sh", "-c", live.next], { env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(processes.exitCode).toBe(0);
  expect(processes.stdout.toString()).toContain(String(process.pid));
  writeFileSync(join(f.state, "approved/inputs/src/app.ts"), "invalid packet");
  const invalid = JSON.parse((await cli(["status", f.project, "--id", "job"], f.env)).stdout);
  expect(invalid.integrity).toBe("invalid");
  expect(invalid.instruction.toLowerCase()).toContain("zapisany stan");
  expect(invalid.next).toBe(`cat ${JSON.stringify(join(f.state, "run.json"))}`);
  const evidence = Bun.spawnSync(["/bin/sh", "-c", invalid.next], { env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(evidence.exitCode).toBe(0);
  expect(JSON.parse(evidence.stdout.toString()).token).toBe(saved.token);
}, 60000);

for (const [mode, status, steps] of [
  ["player-yes", "tak", true], ["player-mixed", "nie", true],
  ["edit", "nieznany", false], ["player-invalid", "nieznany", false],
  ["player-na", "nie dotyczy", true],
] as const) {
  test(`player report: ${mode} preserves delivery and reports ${status}`, async () => {
    const f = fixture(mode), { result, run } = await execute(f);
    expectIntegrated(f, result, run);
    const handoff = readFileSync(join(f.state, "handoff.md"), "utf8");
    const map = JSON.parse(readFileSync(join(f.state, "mapa.html"), "utf8").match(/id="dane">([\s\S]*?)<\/script>/)![1]!);
    expect(handoff).toStartWith(`Prawdziwy przebieg: ${status} — `);
    expect(map.playerReport.declaration).toBe(handoff.split("\n")[0]);
    const prompt = readFileSync(join(f.state, "evidence/arbiter-0.prompt.md"), "utf8");
    expect(prompt).toContain(map.playerReport.declaration);
    if (steps) {
      const expected = ["Uruchom aplikację.", "Otwórz /health i zobacz status ok.", ...(mode === "player-mixed" ? ["Otwórz notatkę i przeczytaj wynik."] : [])];
      expect(map.playerReport.selfCheck).toEqual(expected);
      expect(handoff.trimEnd()).toEndWith(`Sprawdź sam:\n${expected.map((step, index) => `${index + 1}. ${step}`).join("\n")}`);
      if (mode === "player-mixed") {
        expect(prompt).toContain("Nie uruchomiono podglądu notatki.");
        expect(prompt).toContain("HTTP /health 200 ok.");
      }
    } else {
      expect(handoff).not.toContain("Sprawdź sam:");
      expect(map.playerReport.selfCheck).toEqual([]);
      expect(existsSync(join(f.state, "evidence/worker-0-author-report.prompt.md"))).toBe(false);
    }
  }, 120000);
}
