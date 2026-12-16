import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcher } from "./shared.ts";
import { freshProposal, proposalFor } from "./test-proposal.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(unborn = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-git-required-")));
  roots.push(root);
  const project = join(root, "project ' $HOME `literal`"), bin = join(root, "bin"), calls = join(root, "calls.jsonl");
  mkdirSync(project); mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  const models = join(root, "models.json"), brief = join(root, "brief.json");
  writeFileSync(models, JSON.stringify({ king: { client: "omp", model: "openai-codex/gpt-6-luna" }, sage: { client: "claude", model: "haiku" }, queen: { client: "omp", model: "openai-codex/gpt-6-luna" }, worker: { client: "omp", model: "openai-codex/gpt-6-luna" }, arbiter: { client: "claude", model: "haiku" } }));
  writeFileSync(brief, JSON.stringify({ goal: "Write a summary", context: "Private document", constraints: [], inputs: [], outputs: ["summary.md"], acceptance: [{ id: "summary", requirement: "Summary is ready", files: ["summary.md"] }], checks: [] }));
  for (const name of ["omp", "claude", "herdr"]) {
    const path = join(bin, name);
    writeFileSync(path, `#!${process.execPath}
import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2); appendFileSync(${JSON.stringify(calls)}, JSON.stringify({client:${JSON.stringify(name)},args})+'\\n');
if(args[0]==='models') console.log(JSON.stringify({models:[{selector:'openai-codex/gpt-6-luna'},{selector:'anthropic/claude-haiku-5-5'}]}));
else if(args[0]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'}));
else if(${JSON.stringify(name)}==='herdr') {const pane={pane_id:'stub',terminal_id:'stub-terminal',tab_id:'king-tab',workspace_id:'workspace'};console.log(JSON.stringify({result:{panes:[pane],pane}}));}
else process.exit(99);
`);
    chmodSync(path, 0o755);
  }
  const env = { ...process.env, PATH: bin, HERDR_ENV: "1", HERDR_SOCKET_PATH: join(root, "socket"), GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false" };
  if (unborn) {
    const initialized = Bun.spawnSync(["/usr/bin/git", "init", project], { env, stdout: "pipe", stderr: "pipe" });
    if (initialized.exitCode) throw new Error(initialized.stderr.toString());
  }
  const args = (command: "consider" | "deliver", proposal = "0".repeat(64)) => [command, project, "--id", "job", "--models", models, ...(command === "consider" ? ["--intent", "Write a summary"] : ["--proposal", proposal, "--go", "approved summary"])];
  return { root, project, calls, env, args, brief };
}

async function cli(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, launcher, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

for (const unborn of [false, true]) for (const command of ["consider", "deliver"] as const) {
  test(`${command} refuses ${unborn ? "an unborn repository" : "a directory without Git"} before any client call`, async () => {
    const f = fixture(unborn);
    const result = await cli(f.args(command), f.env);
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain("Caissa wymaga repozytorium Git z co najmniej jednym commitem");
    expect(result.stderr).toContain("git add -A && git commit -m base");
    expect(existsSync(f.calls)).toBe(false);
    expect(existsSync(join(f.project, ".git/caissa"))).toBe(false);
    expect(existsSync(`${f.project}.caissa`)).toBe(false);
  });
}

test("the offered command excludes secrets before the first commit, preserves the example and allows deliver", async () => {
  const f = fixture();
  writeFileSync(join(f.project, ".env"), "SECRET_TOKEN=must-not-enter-history\n");
  writeFileSync(join(f.project, ".env.local"), "SECRET_TOKEN=another-private-value\n");
  writeFileSync(join(f.project, ".env.example"), "SECRET_TOKEN=\n");
  writeFileSync(join(f.project, ".gitignore"), "build/"); // No trailing newline.
  mkdirSync(join(f.project, "nested"));
  writeFileSync(join(f.project, "nested/.env"), "NESTED_SECRET=private\n");
  const refused = await cli(f.args("deliver"), f.env);
  expect(refused.exit).toBe(1);
  const command = refused.stderr.split("\n").find((line) => line.startsWith("cd "))!;
  expect(command).toBeDefined();
  const initialized = Bun.spawnSync(["/bin/sh", "-c", command], { cwd: f.root, env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(initialized.exitCode, initialized.stderr.toString()).toBe(0);
  const tracked = Bun.spawnSync(["/usr/bin/git", "-C", f.project, "ls-tree", "-r", "--name-only", "HEAD"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim().split("\n");
  expect(tracked).toEqual([".env.example", ".gitignore"]);
  const ignored = Bun.spawnSync(["/usr/bin/git", "-C", f.project, "check-ignore", ".env", ".env.local", "nested/.env", "build/artifact"], { stdout: "pipe", stderr: "pipe" });
  expect(ignored.exitCode).toBe(0);
  expect(ignored.stdout.toString().trim().split("\n")).toEqual([".env", ".env.local", "nested/.env", "build/artifact"]);
  expect(existsSync(f.calls)).toBe(false);
  // After init there is a repository for a real consultation; before it, any digest must be refused on the Git check alone.
  const consulted = proposalFor(f.project, join(f.project, ".git/caissa/job"), JSON.parse(readFileSync(f.brief, "utf8")));
  const delivered = await cli(freshProposal(f.args("deliver", consulted)), f.env);
  expect(delivered.exit, delivered.stderr).toBe(0);
  const state = JSON.parse(readFileSync(join(f.project, ".git/caissa/job/run.json"), "utf8"));
  expect(state.phase).toBe("queued");
  expect(state.gitBase.baseSha).toMatch(/^[0-9a-f]{40}$/);
  expect(existsSync(`${f.project}.caissa`)).toBe(false);
});
