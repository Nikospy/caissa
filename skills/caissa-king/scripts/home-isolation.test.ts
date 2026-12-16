import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import "./test-home.ts";
import { caissaHome } from "./shared.ts";
import { createWorkspace, inspectGit, removeCheckout } from "./workspace.ts";

const realHome = resolve(join(process.env.HOME || homedir(), ".caissa"));

test("package tests pin CAISSA_HOME to a temporary base", () => {
  const home = process.env.CAISSA_HOME;
  expect(home).toBeTruthy();
  expect(resolve(home!)).toBe(caissaHome());
  expect(caissaHome()).not.toBe(realHome);
  expect(home!.startsWith(homedir() + sep)).toBe(false);
  expect(home!.startsWith(tmpdir())).toBe(true);
  expect(process.env.HOME!.startsWith(tmpdir())).toBe(true);
});

test("caissaHome reads CAISSA_HOME on each call and defaults to ~/.caissa without creating it", async () => {
  const configured = join(tmpdir(), "caissa-home-cfg-unused");
  const alternate = join(tmpdir(), "caissa-home-cfg-other");
  const before = existsSync(realHome) ? statSync(realHome).mtimeMs : null;
  const child = Bun.spawn([process.execPath, "-e", `
import { existsSync, statSync } from "node:fs";
import { caissaHome } from ${JSON.stringify(join(import.meta.dir, "shared.ts"))};
const real = ${JSON.stringify(realHome)};
const before = existsSync(real) ? statSync(real).mtimeMs : null;
process.env.CAISSA_HOME = ${JSON.stringify(configured)};
const first = caissaHome();
process.env.CAISSA_HOME = ${JSON.stringify(alternate)};
const second = caissaHome();
delete process.env.CAISSA_HOME;
const fallback = caissaHome();
const after = existsSync(real) ? statSync(real).mtimeMs : null;
console.log(JSON.stringify({ first, second, fallback, before, after }));
`], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG ?? "C.UTF-8" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr || stdout).toBe(0);
  const seen = JSON.parse(stdout) as { first: string; second: string; fallback: string; before: number | null; after: number | null };
  expect(seen.first).toBe(resolve(configured));
  expect(seen.second).toBe(resolve(alternate));
  expect(seen.fallback).toBe(realHome);
  expect(seen.before).toBe(before);
  expect(seen.after).toBe(before);
  expect(caissaHome()).toBe(resolve(process.env.CAISSA_HOME!));
});

test("createWorkspace does not add its hash to the player's ~/.caissa/wt", () => {
  const playerWt = resolve(join(homedir(), ".caissa", "wt"));
  const before = existsSync(playerWt) ? readdirSync(playerWt) : [];
  const root = mkdtempSync(join(tmpdir(), "caissa-wt-guard-"));
  const project = join(root, "project");
  mkdirSync(project);
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["/usr/bin/git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString() || result.stdout.toString());
  };
  git(["init", "-b", "main"]);
  writeFileSync(join(project, "README.md"), "guard\n");
  git(["add", "README.md"]);
  git(["-c", "user.name=Guard", "-c", "user.email=guard@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base"]);
  const workspace = createWorkspace(project, "guard", inspectGit(project, "guard"));
  try {
    const hash = workspace.path.split(sep).at(-3);
    expect(hash).toBeTruthy();
    const tempWt = realpathSync(join(caissaHome(), "wt"));
    const playerReal = existsSync(playerWt) ? realpathSync(playerWt) : playerWt;
    expect(workspace.path.startsWith(tempWt + sep)).toBe(true);
    expect(workspace.path === playerReal || workspace.path.startsWith(playerReal + sep)).toBe(false);
    const after = existsSync(playerWt) ? readdirSync(playerWt) : [];
    const beforeCount = before.includes(hash!) ? 1 : 0;
    const afterCount = after.includes(hash!) ? 1 : 0;
    expect(afterCount).toBe(beforeCount);
    expect(afterCount).toBe(0);
  } finally {
    removeCheckout(workspace.path);
    rmSync(root, { recursive: true, force: true });
  }
});
