import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { readFailure, recordFailure } from "./failure.ts";
import { launcher } from "./shared.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function root() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "caissa-failure-")));
  roots.push(path);
  return path;
}

test("first failure keeps stage, stack, signal and time; a later write does not replace it", () => {
  const directory = root();
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify({ token: "owner-token", revision: 1 }));
  const error = new Error("original stage exploded");
  recordFailure(directory, error, "recon", "SIGTERM");
  recordFailure(directory, new Error("secondary mask"), "catch");
  const failure = readFailure(directory);
  expect(failure?.stage).toBe("recon");
  expect(failure?.message).toBe("original stage exploded");
  expect(failure?.signal).toBe("SIGTERM");
  expect(failure?.stack).toContain("original stage exploded");
  expect(failure?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(failure?.token).toBe("owner-token");
  expect(failure?.attempt).toBe(1);
});

test("a missing job directory is not created for a failure", () => {
  const missing = join(root(), "absent");
  recordFailure(missing, new Error("too early"), "cli");
  expect(readFailure(missing)).toBeUndefined();
});

test("an operator error keeps the first failure; a new controller token records a new one", () => {
  const directory = root();
  writeFileSync(join(directory, "run.json"), JSON.stringify({ token: "run-token", attempt: 0 }));
  recordFailure(directory, new Error("controller died"), "worker");
  recordFailure(directory, new Error("status refused resume"), "status");
  expect(readFailure(directory)?.message).toBe("controller died");
  writeFileSync(join(directory, "run.json"), JSON.stringify({ token: "resumed-token", attempt: 0 }));
  recordFailure(directory, new Error("resumed controller died"), "checks");
  expect(readFailure(directory)?.message).toBe("resumed controller died");
  expect(readFailure(directory)?.token).toBe("resumed-token");
});

test("status distinguishes an unknown ID from a corrupt saved job", async () => {
  const base = root();
  const project = join(base, "project");
  mkdirSync(project);
  const init = Bun.spawnSync(["/usr/bin/git", "-C", project, "init", "-b", "main"], { stdout: "pipe", stderr: "pipe" });
  if (init.exitCode !== 0) throw new Error(init.stderr.toString());
  const committed = Bun.spawnSync(["/usr/bin/git", "-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"], { stdout: "pipe", stderr: "pipe" });
  if (committed.exitCode !== 0) throw new Error(committed.stderr.toString());
  const bin = join(base, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "bun"));
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexec /usr/bin/git \"$@\"\n");
  Bun.spawnSync(["chmod", "+x", join(bin, "git")]);
  const child = Bun.spawn([process.execPath, launcher, "status", project, "--id", "typo"], { env: { ...process.env, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr).toBe(1);
  expect(stderr).toContain("Nie ma takiego joba");
  const command = stderr.trim().split("\n").at(-1)!;
  expect(command).toContain(" status ");
  expect(command).not.toContain("--id");
  const listed = Bun.spawnSync(["/bin/sh", "-c", command], { env: { ...process.env, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  expect(listed.exitCode, listed.stderr.toString()).toBe(0);
  expect(stdout).toBe("");
  expect(existsSync(join(project, ".git/caissa/typo"))).toBe(false);
  const broken = join(project, ".git/caissa/broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "run.json"), "not JSON");
  recordFailure(broken, new Error("original controller exception"), "checks");
  const status = Bun.spawnSync([process.execPath, launcher, "status", project, "--id", "broken"], { env: { ...process.env, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  expect(status.exitCode).toBe(1);
  expect(JSON.parse(status.stdout.toString()).failure.message).toBe("original controller exception");
});


test("an early CLI error does not create a fake job directory", async () => {
  const base = root();
  const missing = join(base, "no-job");
  const child = Bun.spawn([process.execPath, launcher, "consider", missing, "--id", "early", "--intent", "outline"], { stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  const exit = await child.exited;
  expect(exit).toBe(1);
  expect(stderr).toContain("Caissa:");
  expect(readFailure(join(missing, ".git/caissa/early"))).toBeUndefined();
});

test("SIGTERM during consultation records the signal on the original failure", async () => {
  const base = root();
  const project = join(base, "project");
  mkdirSync(project);
  const directory = join(project, ".git/caissa/signal-id");
  const packet = join(directory, "deliberation/1/packet");
  mkdirSync(packet, { recursive: true });
  mkdirSync(join(directory, "deliberation/1/evidence"));
  const request = { id: "signal-id", project, intent: "outline", answers: [], models: { king: { client: "omp", model: "openai-codex/gpt-6-luna" }, sage: { client: "claude", model: "haiku" }, queen: { client: "omp", model: "openai-codex/gpt-6-luna" } }, trial: false, snapshot: {} };
  const requestBytes = JSON.stringify(request, null, 2) + "\n";
  writeFileSync(join(packet, "request.json"), requestBytes);
  const digest = createHash("sha256").update(requestBytes).digest("hex");
  writeFileSync(join(directory, "deliberation.json"), JSON.stringify({
    version: 1, id: "signal-id", project, revision: 1, phase: "queued", requestDigest: digest,
    token: "owner-token", host: hostname(), socket: "test-socket", updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "omp"), `#!${process.execPath}\nif (process.argv[2] === "models") { console.log(JSON.stringify({ models: [{ selector: "openai-codex/gpt-6-luna" }] })); process.exit(0); }\nawait Bun.sleep(30000);\n`);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nif (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }\nprocess.exit(0);\n`);
  Bun.spawnSync(["chmod", "+x", join(bin, "omp"), join(bin, "claude")]);
  const child = Bun.spawn([process.execPath, launcher, "_consider", directory, "owner-token"], {
    env: { ...process.env, PATH: bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: "test-socket" },
    stdout: "pipe", stderr: "pipe",
  });
  // Real child must reach recon before SIGTERM; fake timers cannot advance another process.
  const deadline = Date.now() + 8000;
  let phase = "";
  while (Date.now() < deadline && phase !== "recon") {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8"));
    phase = parsed && typeof parsed === "object" && "phase" in parsed && typeof parsed.phase === "string" ? parsed.phase : "";
    if (phase !== "recon") await Bun.sleep(40);
  }
  child.kill("SIGTERM");
  await child.exited;
  const failure = readFailure(directory);
  expect(failure?.signal).toBe("SIGTERM");
  expect(failure?.message).toContain("SIGTERM");
  expect(failure?.stage).toBe("recon");
});
