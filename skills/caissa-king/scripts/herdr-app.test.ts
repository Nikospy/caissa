import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closePane, createPane, herdrContext, paneIdle, sameServer, submitController, wakeKing, type Controller } from "./runtime.ts";
import { readHc, updateHc, writeHcStub } from "./hc-stub.ts";

const keys = ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "CAISSA_WAKE", "PATH"];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
let root: string | undefined;
afterEach(() => {
  for (const key of keys) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const tui = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/s/herdr.sock", HERDR_PANE_ID: "w1:p1" };
const app = { HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: "/s/core.sock" };
function only(env: Record<string, string>) {
  for (const key of keys.slice(0, 5)) delete process.env[key];
  Object.assign(process.env, env);
}
const cli = join(import.meta.dir, "caissa.ts");
function run(argv: string[], env: Record<string, string>, cwd = import.meta.dir) {
  const result = Bun.spawnSync([process.execPath, ...argv], { cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, CAISSA_HOME: process.env.CAISSA_HOME!, ...env } });
  return { out: result.stdout.toString() + result.stderr.toString(), exit: result.exitCode };
}

test("herdrContext: old Herdr wins, Herdr app needs id and socket, HERDR_* typed into an hc terminal is no context", () => {
  const cases: [Record<string, string>, unknown][] = [
    [tui, { kind: "tui", socket: "/s/herdr.sock", caller: "w1:p1" }],
    [app, { kind: "app", socket: "/s/core.sock", caller: "t9" }],
    // A TUI pane of a server started from an hc terminal carries stale HC_*.
    [{ ...app, ...tui }, { kind: "tui", socket: "/s/herdr.sock", caller: "w1:p1" }],
    [{}, undefined],
    [{ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, undefined],
    [{ HC_TERMINAL_ID: "t9" }, undefined],
    // The 2026-11-21 workaround: no pane, so the TUI focus would be used.
    [{ ...app, HERDR_ENV: "1", HERDR_SOCKET_PATH: "/s/herdr.sock" }, undefined],
    // Old Herdr without a pane and without Herdr app keeps today's focus fallback.
    [{ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/s/herdr.sock" }, { kind: "tui", socket: "/s/herdr.sock", caller: undefined }],
  ];
  for (const [env, expected] of cases) {
    only(env);
    expect(herdrContext()).toEqual(expected as never);
  }
});

test("sameServer compares the saved socket with the current server of either kind", () => {
  only(app);
  expect(sameServer({ host: hostname(), socket: "/s/core.sock", token: "t" })).toBe(true);
  expect(sameServer({ host: hostname(), socket: "/s/herdr.sock", token: "t" })).toBe(false);
  only(tui);
  expect(sameServer({ host: hostname(), socket: "/s/core.sock", token: "t" })).toBe(false);
});

test("test preload removes HC_* so tests never see the developer's Herdr app", () => {
  const result = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(join(import.meta.dir, "test-home.ts"))}); console.log(Object.keys(process.env).filter((key) => key.startsWith("HC_")).join(",") || "none");`],
    { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, ...app, HC_SCOPE: "x" } });
  expect(result.stdout.toString().trim()).toBe("none");
});

test("deliver and consider pass the context guard in Herdr app and refuse outside Herdr", () => {
  root = mkdtempSync(join(tmpdir(), "caissa-herdr-app-"));
  const project = join(root, "project");
  cpSync(join(import.meta.dir, "../../../fixtures/zadania"), project, { recursive: true, filter: (path) => !path.includes("node_modules") });
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]]) Bun.spawnSync(["git", "-C", project, ...args]);
  writeFileSync(join(root, "empty.json"), "{}");
  const deliver = [cli, "deliver", project, "--id", "app", "--proposal", "0".repeat(64), "--models", join(root, "empty.json"), "--go", "go"];
  const consider = [cli, "consider", project, "--id", "app-c", "--intent", "x", "--models", join(root, "empty.json")];
  for (const argv of [deliver, consider]) {
    expect(run(argv, app).out).not.toContain("requires the current Herdr context");
    expect(run(argv, {}).out).toContain("requires the current Herdr context");
    expect(run(argv, { ...app, HERDR_ENV: "1", HERDR_SOCKET_PATH: "/s/herdr.sock" }).out).toContain("run without HERDR_* overrides");
  }
});

test("init reports Herdr app with hc in PATH", () => {
  root = mkdtempSync(join(tmpdir(), "caissa-herdr-app-"));
  writeFileSync(join(root, "hc"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(root, "hc"), 0o755);
  const path = `${root}:${dirname(process.execPath)}:/usr/bin:/bin`;
  expect(run([cli, "init", root], { ...app, PATH: path }).out).toContain("✓ Herdr");
  expect(run([cli, "init", root], { PATH: path }).out).toContain("✗ Herdr: uruchom króla w panelu Herdr (stare TUI albo Herdr app)");
  expect(run([cli, "init", root], { ...app, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }).out).toContain("✗ Herdr: brak komendy hc w PATH");
});

// Herdr app operations on the hc emulator: the king is t9 in space sp-king, new terminals are t1, t2, … with created_ms 1001, 1002, …
function emulator(terminals?: Parameters<typeof writeHcStub>[2]) {
  root = mkdtempSync(join(tmpdir(), "caissa-hc-"));
  const state = join(root, "hc.json");
  writeHcStub(root, state, terminals);
  only(app);
  process.env.PATH = root;
  return state;
}
const owned = (pane = "t1", terminal = "1001"): Controller => ({ host: hostname(), socket: "/s/core.sock", token: "t", pane, terminal });

test("createPane in Herdr app starts a shell terminal in the king's space that outlives the king, stays silent and removes itself", () => {
  const state = emulator();
  expect(createPane("/project", "job-1")).toEqual({ pane: "t1", terminal: "1001" });
  const run = readHc(state).calls.find((args) => args[0] === "run")!;
  expect(run).toEqual(["run", "--bg", "--cwd", "/project", "--outlive-parent", "--no-notify", "--rm", "--label", "caissa.job=job-1", "--label", "herdr.space=sp-king"]);
  expect(readHc(state).terminals.t1!.labels).toEqual({ "caissa.job": "job-1", "herdr.space": "sp-king" });
});

test("createPane without a king space label starts a hidden but working terminal", () => {
  const state = emulator({ t9: { pid: 100, created_ms: 1 } });
  createPane("/project", "job-1");
  expect(readHc(state).calls.find((args) => args[0] === "run")).not.toContain("herdr.space=sp-king");
});

test("submitController types the quoted controller command into the terminal shell", () => {
  const state = emulator();
  submitController("t9", ["echo", "it's x"]);
  expect(readHc(state).calls.at(-1)).toEqual(["send", "t9", "'echo' 'it'\\''s x'"]);
});

test("paneIdle in Herdr app: idle shell or missing terminal is idle, a busy foreground is not, a core error is unknown", () => {
  const state = emulator();
  expect(paneIdle(owned("t9", "1"))).toBe(true);
  expect(paneIdle(owned("t404"))).toBe(true);
  updateHc(state, (value) => { value.terminals.t9!.foreground = { pid: 101 }; });
  expect(paneIdle(owned("t9", "1"))).toBe(false);
  updateHc(state, (value) => { value.fail = { get: "server" }; });
  expect(paneIdle(owned("t9", "1"))).toBeUndefined();
});

test("paneIdle in Herdr app does not decide on an answer without state or on a terminal that is not ours", () => {
  const state = emulator();
  // An empty stdout parses as {}: no state is no confirmation.
  updateHc(state, (value) => { value.blank = ["get"]; });
  expect(paneIdle(owned("t9", "1"))).toBeUndefined();
  updateHc(state, (value) => { value.blank = []; });
  // A core restart may reuse the address for a foreign terminal: idle or not, it is not the pane this run owns.
  expect(paneIdle(owned("t9", "999"))).toBeUndefined();
  expect(paneIdle(owned("t9", "1"))).toBe(true);
});

test("closePane in Herdr app kills only its own idle terminal; --rm removes it and the not_found reply is the close", () => {
  const state = emulator();
  createPane("/project", "job-1");
  const replaced = owned("t1", "999");
  expect(() => closePane(replaced)).toThrow("Pane ownership changed");
  expect(readHc(state).calls.some((args) => args[0] === "kill")).toBe(false);
  updateHc(state, (value) => { value.terminals.t1!.foreground = { pid: 999 }; });
  expect(() => closePane(owned())).toThrow("Pane ownership changed");
  updateHc(state, (value) => { value.terminals.t1!.foreground = { pid: 201 }; });
  const run = owned();
  closePane(run);
  expect(run.closed).toBe(true);
  expect(readHc(state).terminals.t1).toBeUndefined();
  expect(readHc(state).calls.filter((args) => ["kill", "rm"].includes(args[0]!))).toEqual([["kill", "t1"]]);
});

test("the controller closing its own busy terminal persists closed before the kill", () => {
  const state = emulator();
  createPane("/project", "job-1");
  updateHc(state, (value) => { value.terminals.t1!.foreground = { pid: 999 }; });
  process.env.HC_TERMINAL_ID = "t1";
  const run = { ...owned(), controller: process.pid };
  const persisted: (boolean | undefined)[] = [];
  closePane(run, true, () => persisted.push(run.closed));
  expect(persisted[0]).toBe(true);
  expect(run.closed).toBe(true);
  expect(readHc(state).terminals.t1).toBeUndefined();
});

test("wakeKing in Herdr app sends the prefixed text once; a missing king is skipped; a failed send is not repeated", async () => {
  const state = emulator();
  const evidence = join(root!, "wake.json");
  await wakeKing("t9", "job: done", evidence);
  expect(readHc(state).calls.at(-1)).toEqual(["send", "t9", "[Caissa wake — nie gracz] job: done"]);
  expect(JSON.parse(readFileSync(evidence, "utf8"))).toMatchObject({ pane: "t9", woke: true, attempts: [{ argv: ["hc", "send", "t9", "[Caissa wake — nie gracz] job: done"], exit: 0 }] });
  await wakeKing("t404", "job: done", evidence);
  expect(JSON.parse(readFileSync(evidence, "utf8"))).toMatchObject({ skipped: "pane t404 not found", attempts: [], woke: false });
  updateHc(state, (value) => { value.fail = { send: "server" }; value.failCode = 7; });
  await wakeKing("t9", "job: done", evidence);
  const failed = JSON.parse(readFileSync(evidence, "utf8"));
  expect(failed.attempts).toHaveLength(1);
  // The recorded exit is hc's own, not an invented 1.
  expect(failed.attempts[0]).toMatchObject({ exit: 7, detail: "hc send: server: stub failure" });
  expect(failed.woke).toBe(false);
});

test("wakeKing in Herdr app tells a core error from a missing king", async () => {
  const state = emulator();
  const evidence = join(root!, "wake.json");
  updateHc(state, (value) => { value.fail = { get: "server" }; });
  await wakeKing("t9", "job: done", evidence);
  const wake = JSON.parse(readFileSync(evidence, "utf8"));
  expect(wake.skipped).toBe("pane t9 unreadable: hc get: server: stub failure");
  expect(wake).toMatchObject({ attempts: [], woke: false });
  process.env.PATH = "/nonexistent";
  await wakeKing("t9", "job: done", evidence);
  expect(JSON.parse(readFileSync(evidence, "utf8")).skipped).toBe("pane t9 unreadable: Missing native client: hc");
});
