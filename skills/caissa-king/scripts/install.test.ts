import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { guidance } from "./exits.ts";
import { launcher } from "./shared.ts";

const skill = realpathSync(resolve(dirname(launcher), ".."));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-install-")));
  roots.push(root);
  const home = join(root, "home"), bin = join(root, "bin");
  mkdirSync(home); mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  return { root, home, bin, env: { PATH: bin, HOME: home, CAISSA_HOME: join(home, ".caissa"), LANG: "C.UTF-8" } };
}
async function cli(args: string[], env: Record<string, string>, cwd?: string) {
  const child = Bun.spawn([process.execPath, launcher, ...args], { env, cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["/usr/bin/git", "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { stdout: "pipe", stderr: "pipe" });

test("bun link puts caissa from this package on PATH in a temporary prefix", async () => {
  const { root } = sandbox();
  const prefix = join(root, "bun");
  const linked = Bun.spawnSync([process.execPath, "link"], { cwd: skill, env: { ...process.env, BUN_INSTALL: prefix }, stdout: "pipe", stderr: "pipe" });
  expect(linked.exitCode).toBe(0);
  expect(realpathSync(join(prefix, "bin", "caissa"))).toBe(realpathSync(launcher));
  const help = await cli(["--help"], { PATH: join(prefix, "bin"), HOME: root });
  expect(help.stdout).toContain("caissa install | uninstall");
});

test("install and uninstall are idempotent and only manage their own symlink", async () => {
  const { home, env } = sandbox();
  const link = join(home, ".claude/skills/caissa-king");
  for (const expected of ["Zainstalowane", "Już zainstalowane"]) {
    const result = await cli(["install"], env);
    expect(result.exit).toBe(0);
    expect(result.stdout).toStartWith(`${expected}: ${link} → ${skill}`);
    expect(result.stdout).toContain("bun link"); // caissa is not on this PATH
  }
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(skill);
  expect(readdirSync(join(home, ".claude/skills"))).toEqual(["caissa-king"]);
  expect((await cli(["uninstall"], env)).stdout.trim()).toBe(`Usunięte: ${link}`);
  expect(existsSync(link)).toBe(false);
  expect((await cli(["uninstall"], env)).stdout.trim()).toBe("Nic do usunięcia.");

  mkdirSync(link);
  writeFileSync(join(link, "SKILL.md"), "someone else's skill");
  expect((await cli(["install"], env)).exit).toBe(1);
  expect((await cli(["uninstall"], env)).stdout).toContain("nie jest linkiem Caissy");
  expect(readdirSync(link)).toEqual(["SKILL.md"]);
});

test("a dangling link from a moved clone is repaired by install and removed by uninstall", async () => {
  const { root, home, env } = sandbox();
  const link = join(home, ".claude/skills/caissa-king");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(root, "moved-away/skills/caissa-king"), link);
  expect((await cli(["init", root], env)).stdout).toContain("✗ skill: martwy link → caissa install");
  expect((await cli(["install"], env)).exit).toBe(0);
  expect(readlinkSync(link)).toBe(skill);
  rmSync(link);
  symlinkSync(join(root, "moved-away"), link);
  expect((await cli(["uninstall"], env)).stdout.trim()).toBe(`Usunięte: ${link}`);
  expect(existsSync(link) || Boolean(lstatSync(link, { throwIfNoEntry: false }))).toBe(false);

  // A live foreign link stays untouched.
  mkdirSync(join(root, "other-skill"));
  symlinkSync(join(root, "other-skill"), link);
  expect((await cli(["install"], env)).exit).toBe(1);
  expect((await cli(["uninstall"], env)).stdout).toContain("nie jest linkiem Caissy");
  expect(readlinkSync(link)).toBe(join(root, "other-skill"));
});

test("init reports missing commit, detached HEAD and omp in Polish without writing to the project", async () => {
  const { root, env } = sandbox();
  const project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  writeFileSync(join(project, "notes.md"), "draft");
  const listing = () => readdirSync(project).sort();
  const before = listing();

  const empty = await cli(["init", project], env);
  expect(empty.exit).toBe(1);
  expect(empty.stdout).toContain("✗ git: Caissa wymaga repozytorium Git z co najmniej jednym commitem");
  expect(empty.stdout).toContain("git init && printf");
  expect(empty.stdout).toContain("✗ omp: brak w PATH");
  expect(empty.stdout).toContain("✗ skill: brak → caissa install");
  expect(empty.stdout).toContain("Init niczego nie zapisuje w projekcie.");
  expect(listing()).toEqual(before);
  expect(git(project, "status", "--porcelain").stdout.toString()).toBe("?? notes.md\n");

  git(project, "add", "notes.md"); git(project, "commit", "-q", "-m", "base");
  git(project, "checkout", "-q", "--detach");
  const detached = await cli(["init", project], env);
  const fix = `git -C ${project} switch main`;
  expect(detached.stdout).toContain(`✗ git: odłączony HEAD → ${fix}\n`);
  expect(listing()).toEqual(before);
  expect(git(project, "status", "--porcelain").stdout.toString()).toBe("");

  // The printed fix is pasted verbatim into the player's shell (POSIX quoting: zsh on macOS, sh/bash on Linux), even with HEAD off any branch tip.
  git(project, "commit", "-q", "--allow-empty", "-m", "detached work");
  const offTip = (await cli(["init", project], env)).stdout;
  expect(offTip).toContain(`✗ git: odłączony HEAD → ${fix}\n`);
  for (const shell of ["zsh", "sh"].map((name) => Bun.which(name)).filter((path): path is string => Boolean(path)))
    expect(Bun.spawnSync([shell, "-fc", fix], { env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
  await cli(["install"], env);
  const ready = await cli(["init", project], env);
  expect(ready.stdout).toContain("✓ git: gałąź main");
  expect(ready.stdout).toContain("✓ skill podpięty");
  expect(listing()).toEqual(before);
});

test("operator commands are short only when caissa on PATH resolves to this launcher", () => {
  const context = { project: "/tmp/repo", id: "job", directory: "/tmp/state/job" };
  const { root, bin } = sandbox();
  const saved = process.env.PATH;
  try {
    process.env.PATH = bin;
    expect(guidance("complete", context).command).toBe(`bun ${JSON.stringify(launcher)} status "/tmp/repo" --id job`);
    writeFileSync(join(root, "other.ts"), "");
    symlinkSync(join(root, "other.ts"), join(bin, "caissa"));
    expect(guidance("complete", context).command).toStartWith("bun ");
    rmSync(join(bin, "caissa"));
    symlinkSync(launcher, join(bin, "caissa"));
    expect(guidance("complete", context).command).toBe(`caissa status "/tmp/repo" --id job`);
    expect(guidance("failure", context).command).toBe(`caissa resume "/tmp/repo" --id job`);
  } finally { process.env.PATH = saved; }
});
