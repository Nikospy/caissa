import "./test-home.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { launcher } from "./shared.ts";
import { stopJob } from "./stop.ts";
import { closePane } from "./runtime.ts";
import { processStart } from "./recovery.ts";

async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw Error("process checkpoint timed out"); await Bun.sleep(10); }
}
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }
function executable(bin: string, name: string, source: string) {
  writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`); chmodSync(join(bin, name), 0o755);
}

test("stop CLI kills a controller and its detached model, retaining work and target", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-stop-")), bin = join(root, "bin"); mkdirSync(bin);
  const project = join(root, "project"); mkdirSync(project);
  for (const args of [["init", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base"]]) {
    expect(Bun.spawnSync(["/usr/bin/git", "-C", project, ...args]).exitCode).toBe(0);
  }
  executable(bin, "git", `const r=Bun.spawnSync(['/usr/bin/git',...process.argv.slice(2)]);process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exit(r.exitCode);`);
  executable(bin, "herdr", `console.log(JSON.stringify({result:{panes:[]}}));`);
  const directory = join(project, ".git/caissa/stopped"), evidence = join(directory, "evidence"); mkdirSync(evidence, {recursive:true});
  const stub = join(root, "controller.ts");
  writeFileSync(stub, `import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs'; const child=spawn('/bin/sleep',['300'],{detached:true,stdio:'ignore'});writeFileSync(${JSON.stringify(join(root,"child"))},String(child.pid));setInterval(()=>{},1000);`);
  const controller = spawn(process.execPath, [stub], {stdio:"ignore"});
  let child = 0;
  try {
    await until(() => existsSync(join(root, "child"))); child = Number(readFileSync(join(root,"child"),"utf8"));
    writeFileSync(join(evidence,"model.stdout.process.json"),JSON.stringify({host:hostname(),owner:controller.pid,pid:child,stopped:false}));
    writeFileSync(join(directory,"run.json"),JSON.stringify({version:1,id:"stopped",project,packetDigest:"packet",approval:"go",token:"token",host:hostname(),socket:"socket",pane:"p",terminal:"t",herdrWorkspace:"ws",controller:controller.pid,phase:"worker",updatedAt:"",attempt:0}));
    const statePath=join(directory,"run.json"), state=JSON.parse(readFileSync(statePath,"utf8"));
    state.models={queen:{client:"omp",model:"openai-codex/gpt-6-luna"},worker:{client:"omp",model:"openai-codex/gpt-6-luna"},arbiter:{client:"claude",model:"haiku"}};
    state.metrics={startedAt:new Date(Date.now()-600_000).toISOString(),totalMs:1250};
    writeFileSync(statePath,JSON.stringify(state));
    writeFileSync(join(directory,"work-retained"),"work");
    const env = {...process.env,PATH:bin,HERDR_ENV:"1",HERDR_SOCKET_PATH:"socket"};
    const result = Bun.spawn([process.execPath,launcher,"stop",project,"--id","stopped"],{env,stdout:"pipe",stderr:"pipe"});
    expect(await result.exited, await new Response(result.stderr).text()).toBe(0);
    await until(()=>!alive(controller.pid!) && !alive(child));
    expect(JSON.parse(readFileSync(join(directory,"run.json"),"utf8"))).toMatchObject({phase:"blocked",closed:true,reason:"stopped",problem:"zatrzymane przez gracza",resumePhase:"worker"});
    const ledgerPath = join(process.env.CAISSA_HOME!, "ksiega.jsonl");
    let ledgerRows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.id === "stopped" && row.repo === state.project);
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]).toMatchObject({ id: "stopped", reason: "stopped", result: "odmowa" });
    const repeated = Bun.spawn([process.execPath,launcher,"stop",project,"--id","stopped"],{env,stdout:"pipe",stderr:"pipe"});
    expect(await repeated.exited, await new Response(repeated.stderr).text()).toBe(0);
    ledgerRows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.id === "stopped" && row.repo === state.project);
    expect(ledgerRows).toHaveLength(1);
    expect(readFileSync(join(directory,"work-retained"),"utf8")).toBe("work");
    expect(JSON.parse(readFileSync(join(directory,"run.json"),"utf8")).metrics.totalMs).toBeGreaterThanOrEqual(600_000);
    expect(Bun.spawnSync(['/usr/bin/git','-C',project,'log','--format=%s','-1']).stdout.toString().trim()).toBe('base');
    const status=Bun.spawn([process.execPath,launcher,'status',project],{env,stdout:'pipe',stderr:'pipe'});
    expect(await new Response(status.stdout).text()).not.toContain('stopped'); await status.exited;
  } finally {
    controller.kill("SIGKILL"); if(child)try{process.kill(-child,"SIGKILL");}catch{} rmSync(root,{recursive:true,force:true});
  }
});
test("a signal stop records the failed job in the ledger", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-stop-signal-"));
  const directory = join(root, "job");
  mkdirSync(directory, { recursive: true });
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(directory, "run.json"), JSON.stringify({
    // A unique id: the package runs every file in one process with one CAISSA_HOME, and discussion.test.ts records "signal" jobs too.
    version: 1, id: "stop-signal", project, token: "token", host: hostname(), phase: "worker",
    updatedAt: new Date().toISOString(), attempt: 0, approval: "go",
    metrics: { startedAt: new Date(Date.now() - 1000).toISOString(), totalMs: 0 },
  }));
  try {
    await stopJob(directory, "SIGTERM");
    const rows = readFileSync(join(process.env.CAISSA_HOME!, "ksiega.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.id === "stop-signal");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: "blocked", reason: "failure", problem: "Kontroler zatrzymany przez SIGTERM." });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Q6: between a failed call and its retry the controller waits up to 16 min while job.pid still names the finished call's group.
test("stop does not kill the group of a finished call that job.pid still names", async () => {
  for (const stopped of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "caissa-stop-finished-"));
    const directory = join(root, "job");
    mkdirSync(join(directory, "evidence"), { recursive: true });
    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    writeFileSync(join(directory, "evidence/worker-0-x.stdout.process.json"), JSON.stringify({ host: hostname(), owner: process.pid, pid, stopped }));
    writeFileSync(join(directory, "run.json"), JSON.stringify({
      version: 1, id: `stop-finished-${stopped}`, project: root, token: "token", host: hostname(), phase: "worker",
      updatedAt: new Date().toISOString(), attempt: 0, approval: "go", work: { jobs: [{ pid, phase: "running" }] },
    }));
    try {
      await stopJob(directory, "SIGTERM");
      await Bun.sleep(100);
      expect(alive(pid)).toBe(stopped);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
      rmSync(root, { recursive: true, force: true });
    }
  }
});

// Q12b: 6 of 11 stops in the Mac copy closed a job whose controller was already gone; a reused PID may name a player's process.
const older = (s: string) => s.replace(/\d+$/, "0");
async function group() { const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); await until(() => processStart(child.pid!) !== undefined); return child.pid!; }
test("stop spares a later process under a recorded PID and says so; the job's own process and old records die as before", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_ENV: "1", HERDR_SOCKET_PATH: "socket", HERDR_PANE_ID: "p" });
  try {
    const cases: { where: "controller" | "journal" | "conflict"; start?: (id: string) => string; spared: boolean }[] = [
      { where: "controller", start: older, spared: true }, { where: "controller", start: (id) => id, spared: false }, { where: "controller", spared: false },
      { where: "journal", start: older, spared: true }, { where: "journal", start: (id) => id, spared: false }, { where: "journal", spared: false },
      { where: "conflict", start: older, spared: false },
    ];
    for (const c of cases) {
      const root = mkdtempSync(join(tmpdir(), "caissa-stop-reused-")), directory = join(root, "job");
      mkdirSync(join(directory, "evidence"), { recursive: true });
      const pid = await group(), id = processStart(pid)!, start = c.start?.(id);
      const run: Record<string, unknown> = { version: 1, id: `stop-reused-${c.where}`, project: root, token: "token", host: hostname(), socket: "socket", phase: "worker",
        updatedAt: new Date().toISOString(), attempt: 0, approval: "go" };
      const journal = (name: string, value?: string) => writeFileSync(join(directory, `evidence/${name}.stdout.process.json`), JSON.stringify({ host: hostname(), owner: 2147483646, pid, stopped: false, ...(value ? { start: value } : {}) }));
      if (c.where === "controller") Object.assign(run, { controller: pid }, start ? { controllerStart: start } : {});
      else { run.work = { jobs: [{ pid, phase: "running" }] }; journal("check-0-0", start); }
      if (c.where === "conflict") journal("check-0-1", id.replace(/\d+$/, "1"));
      writeFileSync(join(directory, "run.json"), JSON.stringify(run));
      try {
        const result = c.where === "controller" ? await stopJob(directory) : await stopJob(directory, "SIGTERM");
        await Bun.sleep(300);
        const label = `${c.where} ${start === undefined ? "without start" : start === id ? "equal start" : "older start"}`;
        expect(alive(pid), label).toBe(c.spared);
        const warnings: string[] = JSON.parse(readFileSync(join(directory, "run.json"), "utf8")).warnings ?? [];
        expect(warnings.filter((w) => w.includes(`PID ${pid}`)), label).toHaveLength(c.spared ? 1 : 0);
        expect(result.spared, label).toBe(c.spared ? warnings.find((w) => w.includes(`PID ${pid}`)) : undefined);
      } finally {
        try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
        rmSync(root, { recursive: true, force: true });
      }
    }
  } finally { process.env = saved; }
});

test("stop CLI keeps a later process under the saved controller PID alive and names it in one sentence", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-stop-cli-reused-")), bin = join(root, "bin"); mkdirSync(bin);
  const project = join(root, "project"); mkdirSync(project);
  for (const args of [["init", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base"]]) {
    expect(Bun.spawnSync(["/usr/bin/git", "-C", project, ...args]).exitCode).toBe(0);
  }
  executable(bin, "git", `const r=Bun.spawnSync(['/usr/bin/git',...process.argv.slice(2)]);process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exit(r.exitCode);`);
  executable(bin, "herdr", `console.log(JSON.stringify({result:{panes:[]}}));`);
  const directory = join(project, ".git/caissa/reused"); mkdirSync(join(directory, "evidence"), { recursive: true });
  const pid = await group();
  try {
    writeFileSync(join(directory, "run.json"), JSON.stringify({ version: 1, id: "reused", project, packetDigest: "packet", approval: "go", token: "token", host: hostname(), socket: "socket",
      controller: pid, controllerStart: older(processStart(pid)!), phase: "worker", updatedAt: "", attempt: 0 }));
    const result = Bun.spawn([process.execPath, launcher, "stop", project, "--id", "reused"], { env: { ...process.env, PATH: bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: "socket" }, stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(result.stdout).text();
    expect(await result.exited, await new Response(result.stderr).text()).toBe(0);
    await Bun.sleep(300);
    expect(alive(pid)).toBe(true);
    const lines = stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("zatrzymane przez gracza; gałęzie i worktree zachowane.");
    expect(lines[1]).toContain(`PID ${pid}`);
    expect(JSON.parse(readFileSync(join(directory, "run.json"), "utf8"))).toMatchObject({ phase: "blocked", reason: "stopped", warnings: [lines[1]] });
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("successful self panel close tolerates the CLI hangup only after observing absence", () => {
  const root=mkdtempSync(join(tmpdir(),'caissa-self-close-')); const saved={...process.env};
  try {
    executable(root,'herdr',`const args=process.argv.slice(2);const fs=require('node:fs');const marker=${JSON.stringify(join(root,'closed'))};const pane={pane_id:'p',terminal_id:'t'};if(args[1]==='close'){fs.writeFileSync(marker,'1');process.kill(process.pid,'SIGHUP')}console.log(JSON.stringify({result:{panes:fs.existsSync(marker)?[]:[pane],pane,process_info:{shell_pid:1,foreground_process_group_id:1}}}));`);
    Object.assign(process.env,{PATH:root,HERDR_ENV:'1',HERDR_SOCKET_PATH:'socket',HERDR_PANE_ID:'p'});
    const state={host:hostname(),socket:'socket',token:'t',pane:'p',terminal:'t',herdrWorkspace:'ws',controller:process.pid,closed:false};
    closePane(state,true); expect(state.closed).toBe(true);
  } finally { process.env=saved; rmSync(root,{recursive:true,force:true}); }
});
