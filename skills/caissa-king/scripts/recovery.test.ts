import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { archiveEvidence, assertProcessesStopped, processStart, psStart, startedLater } from "./recovery.ts";
import { runProcess } from "./runtime.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("resume refuses a live read-only model, an unknown spawn, and a foreign host", () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-recovery-")); roots.push(root);
  const evidence = join(root, "evidence"); mkdirSync(evidence);
  const path = join(evidence, "queen.stdout.process.json");
  for (const state of [
    { host: hostname(), owner: process.pid, pid: process.pid, stopped: false },
    { host: hostname(), owner: 2147483647, stopped: false },
    { host: "another-host", owner: 2147483647, pid: 2147483647, stopped: false },
  ]) {
    writeFileSync(path, JSON.stringify(state));
    expect(() => assertProcessesStopped(root)).toThrow(/Live|Unknown/);
  }
});

test("successive resumes preserve independent log and failure snapshots", () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-recovery-")); roots.push(root);
  mkdirSync(join(root, "evidence"));
  const stderr = join(root, "evidence/check-0-1.stderr");
  writeFileSync(stderr, "first check hung\n");
  writeFileSync(join(root, "failure.json"), JSON.stringify({ message: "timeout after 1500ms" }));
  const first = archiveEvidence(root);
  writeFileSync(stderr, "second check failed\n");
  writeFileSync(join(root, "failure.json"), JSON.stringify({ message: "second failure" }));
  const second = archiveEvidence(root);
  writeFileSync(stderr, "latest check passed\n");
  expect(readFileSync(join(first, "evidence/check-0-1.stderr"), "utf8")).toBe("first check hung\n");
  expect(JSON.parse(readFileSync(join(first, "failure.json"), "utf8")).message).toBe("timeout after 1500ms");
  expect(readFileSync(join(second, "evidence/check-0-1.stderr"), "utf8")).toBe("second check failed\n");
  expect(JSON.parse(readFileSync(join(second, "failure.json"), "utf8")).message).toBe("second failure");
  expect(readFileSync(stderr, "utf8")).toBe("latest check passed\n");
});

test("evidence history retains only the two newest resume snapshots", () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-recovery-")); roots.push(root);
  mkdirSync(join(root, "evidence"));
  const stderr = join(root, "evidence/check.stderr");
  const history = join(root, "evidence-history");
  for (const text of ["one\n", "two\n", "three\n"]) {
    writeFileSync(stderr, text);
    archiveEvidence(root);
  }
  expect(readdirSync(history).sort()).toEqual(["resume-2", "resume-3"]);
  expect(readFileSync(join(history, "resume-2/evidence/check.stderr"), "utf8")).toBe("two\n");
  expect(readFileSync(join(history, "resume-3/evidence/check.stderr"), "utf8")).toBe("three\n");
});


// Q12 (T296 planowanie-prostsze): a PID counts as foreign only when the process now under it started later than the recorded one.
const older = (id: string) => id.replace(/\d+$/, "0");
const newer = (id: string) => id.replace(/\d+$/, (n) => String(Number(n) + 10 ** 9));
function journal(root: string, name: string, state: Record<string, unknown>) {
  writeFileSync(join(root, "evidence", `${name}.stdout.process.json`), JSON.stringify({ host: hostname(), owner: 2147483646, stopped: true, ...state }));
}

test("a journal PID now owned by a later process does not block resume; the job's own live process, a future start and an old record still do", async () => {
  const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const pid = sleeper.pid, id = processStart(pid)!;
    expect(id).toBeString();
    const fresh = () => { const root = mkdtempSync(join(tmpdir(), "caissa-recovery-")); roots.push(root); mkdirSync(join(root, "evidence")); return root; };
    let root = fresh();
    journal(root, "check-0-0", { pid, start: older(id) });
    expect(() => assertProcessesStopped(root)).not.toThrow();
    expect(() => assertProcessesStopped(root, [{ pid }])).not.toThrow();
    for (const start of [id, newer(id), undefined]) {
      root = fresh();
      journal(root, "check-0-0", { pid, ...(start === undefined ? {} : { start }) });
      expect(() => assertProcessesStopped(root)).toThrow(/Live process\/group/);
    }
    expect(() => assertProcessesStopped(fresh(), [{ pid }])).toThrow(/Live worker/);
    // Two journals of one PID with different older starts each pass alone; the worker inherits no start (F6, N1).
    root = fresh();
    journal(root, "check-0-0", { pid, start: older(id) });
    journal(root, "check-0-1", { pid, start: id.replace(/\d+$/, "1") });
    expect(() => assertProcessesStopped(root)).not.toThrow();
    expect(() => assertProcessesStopped(root, [{ pid }])).toThrow(/Live worker/);
  } finally { sleeper.kill(); }
});

test("processStart orders processes by start", async () => {
  // Two spawns within one clock tick (Linux, 10 ms) or second (macOS) share a start: expected, and it only ever refuses.
  const a = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(1100);
  const b = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const first = processStart(a.pid)!, second = processStart(b.pid)!;
    expect(processStart(a.pid)).toBe(first);
    expect(startedLater(second, first)).toBe(true);
    expect(startedLater(first, second)).toBe(false);
    expect(startedLater(first, first)).toBe(false);
  } finally { a.kill(); b.kill(); }
});

test("processStart never throws and unreadable or foreign-namespace identities never count as later", async () => {
  expect(processStart(2147483646)).toBeUndefined();
  const gone = Bun.spawn(["true"]);
  await gone.exited;
  expect(processStart(gone.pid)).toBeUndefined();
  const id = processStart(process.pid)!;
  expect(id).toBeString();
  expect(startedLater("x", older(id))).toBe(false);
  expect(startedLater(newer(id), "x")).toBe(false);
  expect(startedLater(undefined, older(id))).toBe(false);
  const [boot, , start] = id.split("/");
  expect(startedLater(newer(id), `${boot}/pid:[1]/${start}`)).toBe(false);
});

test("the macOS start reading ignores the caller's time zone", () => {
  const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const zone = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    const utc = psStart(sleeper.pid);
    process.env.TZ = "America/New_York";
    expect(utc).toMatch(/^mac\/-\/\d+$/);
    expect(psStart(sleeper.pid)).toBe(utc);
    expect(psStart(2147483646)).toBeUndefined();
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    sleeper.kill();
  }
});

test("runProcess journals the child's start", async () => {
  const root = mkdtempSync(join(tmpdir(), "caissa-recovery-")); roots.push(root);
  const stdout = join(root, "sleep.stdout");
  await runProcess({ argv: ["sleep", "0"], cwd: root, stdout, stderr: join(root, "sleep.stderr"), timeoutMs: 10_000 });
  const state = JSON.parse(readFileSync(`${stdout}.process.json`, "utf8"));
  expect(state.stopped).toBe(true);
  expect(state.start).toBeString();
});
