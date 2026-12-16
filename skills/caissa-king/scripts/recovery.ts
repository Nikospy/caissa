import { constants, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative } from "node:path";
import { caissaHome, covers } from "./shared.ts";

// A reused PID may cause a conservative refusal, never a duplicate writer: a PID counts as foreign only when the process now under it started later than the recorded one.
export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Unknown process identity; inspect status before resume.");
  for (const id of [pid, -pid]) {
    try { process.kill(id, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true; }
  }
  return false;
}

// Start identity "<boot>/<PID namespace>/<start>": Linux kernel ticks since boot (no wall clock), macOS p_start from ps in UTC.
// Never throws: journal.started runs where an exception kills the child's group. undefined never frees a PID.
export function psStart(pid: number): string | undefined {
  try {
    const result = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { TZ: "UTC", LC_ALL: "C" }, stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const seconds = Date.parse(`${result.stdout.toString().trim()} UTC`) / 1000;
    return result.exitCode === 0 && Number.isSafeInteger(seconds) ? `mac/-/${seconds}` : undefined;
  } catch { return undefined; }
}
export function processStart(pid: number): string | undefined {
  if (!existsSync("/proc/self/stat")) return psStart(pid);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return start && /^\d+$/.test(start) ? `${boot}/${readlinkSync("/proc/self/ns/pid")}/${start}` : undefined;
  } catch { return undefined; }
}
export function startedLater(now: string | undefined, recorded: string): boolean {
  const [a, b] = [now, recorded].map((s) => s?.match(/^(.+)\/(.+)\/(\d+)$/));
  if (!a || !b || a[2] !== b[2]) return false; // unreadable or another PID namespace: refuse
  return a[1] !== b[1] || Number(a[3]) > Number(b[3]); // another boot or a later start: foreign
}
// T296 planowanie-prostsze (client-app, 2026-11-10): after a Mac restart PID 5905 from a check journal belonged to callintelligenced
// and resume refused; on a Mac the PID counter wraps in as little as 41 s. A reused PID starts later than the recorded process, and POSIX
// never reuses a PID while a group with that number lives, so a later start under it means our group is gone.
// An equal, earlier (clock moved back) or unreadable start refuses, never a second writer.
export function processLive(pid: number, start?: string): boolean {
  if (!processAlive(pid)) return false;
  return start === undefined || !startedLater(processStart(pid), start);
}

// Q12b: 6 of 11 stops in the Mac copy closed a job whose controller was already gone (30 s – 6 min), shooting at a stale PID.
// Same rule as resume (Q12): foreign only when the process now under the PID started later; no record, equal or unreadable start shoots as before.
// Never PID 0/1 or this process: kill(-1) signals every process of the user (Q18: journals under a check's TMPDIR are foreign data).
const foreign = (pid: number, start?: string) => processAlive(pid) && !processLive(pid, start);
export function killProcess(pid: number, signal: NodeJS.Signals, group = false, start?: string, spared?: Set<number>) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (foreign(pid, start)) { spared?.add(pid); return; }
  try { process.kill(group ? -pid : pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

export function processJournal(stdout: string) {
  const path = `${stdout}.process.json`;
  const state: { host: string; owner: number; pid?: number; start?: string; stopped: boolean } = { host: hostname(), owner: process.pid, stopped: false };
  const save = () => writeFileSync(path, JSON.stringify(state));
  save(); // Missing PID after an interrupted spawn is ambiguous, not permission to replay.
  return {
    started(pid: number) { state.pid = pid; state.start = processStart(pid); save(); },
    stopped() { state.stopped = true; save(); },
  };
}
// Current paths remain stable for status/handoff. Each accepted resume freezes the
// previous evidence first; independent CoW copies cannot be truncated by the next run.
export function archiveEvidence(directory: string): string {
  const history = join(directory, "evidence-history");
  mkdirSync(history, { recursive: true });
  let revision = 1;
  while (existsSync(join(history, `resume-${revision}`))) revision++;
  const snapshot = join(history, `resume-${revision}`);
  mkdirSync(snapshot);
  try {
    for (const name of ["evidence", "failure.json", "run.json", "metrics.json", "handoff.md", "calls.jsonl"]) {
      const source = join(directory, name);
      if (existsSync(source)) cpSync(source, join(snapshot, name), { recursive: true, mode: constants.COPYFILE_FICLONE, preserveTimestamps: true });
    }
    const oldSnapshots = readdirSync(history)
      .filter((name) => /^resume-\d+$/.test(name))
      .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)))
      .slice(0, -2);
    for (const old of oldSnapshots) rmSync(join(history, old), { recursive: true, force: true });
    return snapshot;
  } catch (error) {
    rmSync(snapshot, { recursive: true, force: true });
    throw error;
  }
}


export function assertProcessesStopped(directory: string, workers: { pid?: number }[] = []) {
  const evidence = join(directory, "evidence");
  const starts = new Map<number, string | undefined>(); // two journals of one PID that disagree give no start (refuse)
  for (const name of existsSync(evidence) ? readdirSync(evidence) : []) {
    if (name.endsWith(".prompt.md") && !existsSync(join(evidence, name.replace(/\.prompt\.md$/, ".stdout.process.json")))) {
      const exitPath = join(evidence, name.replace(/\.prompt\.md$/, ".exit.json"));
      if (!existsSync(exitPath)) throw new Error(`Unknown process ownership: ${name}; missing spawn/exit checkpoint.`);
      const exit = JSON.parse(readFileSync(exitPath, "utf8"));
      if (exit.pid && processAlive(exit.pid)) throw new Error(`Live model/group ${exit.pid}; use status.`);
    }
    if (!name.endsWith(".process.json")) continue;
    const state = JSON.parse(readFileSync(join(evidence, name), "utf8"));
    if (state.host !== hostname() || (!state.stopped && !state.pid)) throw new Error(`Unknown process ownership: ${name}; use status, do not replay.`);
    if (state.pid) starts.set(state.pid, starts.has(state.pid) && starts.get(state.pid) !== state.start ? undefined : state.start);
    if (state.pid && processLive(state.pid, state.start)) throw new Error(`Live process/group ${state.pid}; use status, do not replay.`);
  }
  for (const job of workers) if (job.pid && processLive(job.pid, starts.get(job.pid))) throw new Error(`Live worker/group ${job.pid}; use status.`);
}

// S-29 profile-photos-2: after a 2 h worker timeout killed its group, `astro dev` (pids 97742/97762) had left the group and held port 4410 until the player killed it.
// Kills this user's processes whose cwd lies in one job's directory under ~/.caissa/wt; never the player's repository, another job or anything outside.
// Never throws: it runs in the model call's finally, where an error would hide the model's own result.
export function reapOrphans(root: string): { killed: string[]; problem?: string } {
  let base: string, directory: string;
  try { base = realpathSync(join(caissaHome(), "wt")); directory = realpathSync(root); }
  catch { return { killed: [] }; }
  if (!covers(base, directory) || relative(base, directory).split("/").length < 2) return { killed: [] };
  let processes;
  try { processes = processCwds(); }
  catch (error) { return { killed: [], problem: error instanceof Error ? error.message : String(error) }; }
  return { killed: processes.flatMap(({ pid, command, cwd }) => {
    if (pid === process.pid || pid === process.ppid || !covers(directory, cwd)) return [];
    try { process.kill(pid, "SIGKILL"); return [`${pid} ${command}`]; }
    catch { return []; }
  }) };
}
function processCwds(): { pid: number; command: string; cwd: string }[] {
  const uid = process.getuid!();
  if (existsSync("/proc/self/cwd")) return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      if (statSync(`/proc/${name}`).uid !== uid) return [];
      return [{ pid: Number(name), cwd: readlinkSync(`/proc/${name}/cwd`), command: readFileSync(`/proc/${name}/comm`, "utf8").trim() }];
    } catch { return []; }
  });
  // macOS: absolute path, because model and test environments carry a hermetic PATH.
  const rows: { pid: number; command: string; cwd: string }[] = [];
  for (const line of Bun.spawnSync(["/usr/sbin/lsof", "-a", "-d", "cwd", "-u", String(uid), "-Fpcn"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().split("\n")) {
    const row = rows.at(-1);
    if (line[0] === "p") rows.push({ pid: Number(line.slice(1)), command: "", cwd: "" });
    else if (row && line[0] === "c") row.command = line.slice(1);
    else if (row && line[0] === "n") row.cwd = line.slice(1);
  }
  return rows.filter((row) => row.cwd);
}
