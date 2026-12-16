import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateBrief, validateModels } from "./outcome.ts";
import type { Brief, Models } from "./outcome.ts";
import { validateCounselModels, validateProposal } from "./proposal.ts";
import type { Proposal, Sage } from "./proposal.ts";
import { covers, defaultTimeouts, launcher, object, portable, text, timeoutMs } from "./shared.ts";
import { validateWorkPlan } from "./work.ts";

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function project() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "caissa-shared-")));
  temporary.push(path);
  return path;
}

const brief: Brief = {
  goal: "Revise the summary", context: "Preserve the approved source facts", constraints: [],
  inputs: ["source.md"], outputs: ["summary.md"],
  acceptance: [{ id: "facts", requirement: "Preserve source facts", files: ["summary.md"] }], checks: [],
};

test("default stage budgets cover real jobs and explicit brief limits win", () => {
  expect(defaultTimeouts.agentMs).toBeGreaterThanOrEqual(45 * 60_000);
  expect(defaultTimeouts.checkMs).toBeGreaterThanOrEqual(40 * 60_000);
  const custom = validateBrief({ ...brief, timeouts: { agentMs: 1234, checkMs: 5678 } });
  expect(timeoutMs(custom.timeouts?.agentMs, defaultTimeouts.agentMs)).toBe(1234);
  expect(timeoutMs(custom.timeouts?.checkMs, defaultTimeouts.checkMs)).toBe(5678);
});
const models: Models = {
  queen: { client: "omp", model: "openai-codex/gpt-6-luna" },
  worker: { client: "omp", model: "openai-codex/gpt-6-luna" },
  arbiter: { client: "claude", model: "haiku" },
};
const counsel = { king: models.queen, sage: models.arbiter, queen: models.worker };
const sage: Sage = { issues: [{ id: "privacy", concern: "Publication is not authorized", consequence: "A draft might be published", suggestion: "Keep this outcome local" }] };
const badNumbers = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "1000", null, true];

function proposal(value: Brief): Proposal {
  return {
    summary: "Prepare a private outline",
    facts: [{ kind: "observed", statement: "Publication requires a separate decision", source: "source.md", quote: "Private draft only" }],
    preserve: ["No publication"],
    options: [
      { id: "draft", description: "Local outline", benefits: ["Review before publication"], costs: ["Not distributed"] },
      { id: "wait", description: "Do nothing", benefits: ["No changes"], costs: ["No outline"] },
    ],
    recommendation: { optionId: "draft", why: "Fits the request without publishing" },
    questions: [],
    acceptance: value.acceptance,
    sageResponses: [{ issueId: "privacy", action: "adopted", why: "Output is only a local file", questionId: null }],
    tools: [], skills: [], mcp: [],
    brief: value,
  };
}

test("guards reject empty text, arrays and non-objects at the brief boundary", () => {
  expect(object(null)).toBe(false);
  expect(object([])).toBe(false);
  expect(object("brief")).toBe(false);
  expect(object(() => {})).toBe(false);
  expect(object({})).toBe(true);
  expect(text("")).toBe(false);
  expect(text(" \n")).toBe(false);
  expect(text(1)).toBe(false);
  expect(text("goal")).toBe(true);
  expect(() => validateBrief(null)).toThrow(/goal/);
  expect(() => validateBrief([])).toThrow(/goal/);
  expect(() => validateBrief({ ...brief, goal: "   " })).toThrow(/goal/);
  expect(() => validateBrief({ ...brief, constraints: [" "] })).toThrow(/constraints/);
});

test("path ownership treats case and Unicode aliases as the same path, not a longer name", () => {
  const nfc = "caf\u00e9.md";
  const nfd = "cafe\u0301.md";
  expect(portable(nfc)).toBe(portable(nfd));
  expect(covers("Summary.md", "summary.md")).toBe(true);
  expect(covers("lessons", "lessons/a.md")).toBe(true);
  expect(covers("lesson", "lessons/a.md")).toBe(false);
  expect(covers("summary.md", "summary.md.bak")).toBe(false);
  expect(() => validateBrief({ ...brief, inputs: ["A.md", "a.md"] })).toThrow(/unique/);
  expect(() => validateBrief({ ...brief, inputs: ["docs", "docs/a.md"] })).toThrow(/unique/);
  expect(() => validateBrief({ ...brief, outputs: [nfc, nfd] })).toThrow(/unique/);
  expect(validateBrief({ ...brief, outputs: ["lessons", "lessons/a.md"] }).outputs).toEqual(["lessons", "lessons/a.md"]);
  const plan = { rationale: "One owner for each approved name", tasks: [
    { id: "a", instructions: "Write the first approved file", dependsOn: [], outputs: ["summary.md"] },
    { id: "b", instructions: "Write the aliased approved file", dependsOn: [], outputs: ["Summary.md"] },
  ] };
  expect(() => validateWorkPlan(plan, brief)).toThrow(/ownership conflict/);
  expect(() => validateWorkPlan({ rationale: plan.rationale, tasks: [
    { id: "a", instructions: "Write the NFC name", dependsOn: [], outputs: [nfc] },
    { id: "b", instructions: "Write the NFD name", dependsOn: [], outputs: [nfd] },
  ] }, { ...brief, outputs: [nfc] })).toThrow(/ownership conflict/);
  const siblings = validateWorkPlan({ rationale: "Separate owners for a primary file and supporting sibling", tasks: [
    plan.tasks[0],
    { id: "support", instructions: "Maintain the supporting sibling", dependsOn: [], outputs: ["summary.md.bak"] },
  ] }, brief);
  expect(siblings.tasks.map((task) => task.outputs)).toEqual([["summary.md"], ["summary.md.bak"]]);
});

test("primary output ownership is case-insensitive and supporting files keep separate owners", () => {
  const plan = validateWorkPlan({ rationale: "One writer", tasks: [{ id: "author", instructions: "Write", dependsOn: [], outputs: ["Summary.md"] }] }, { ...brief, outputs: ["summary.md"] });
  expect(plan.tasks[0].outputs).toEqual(["Summary.md"]);
  const extended = validateWorkPlan({ rationale: "Primary author and supporting notes", tasks: [
    ...plan.tasks,
    { id: "support", instructions: "Adapt the supporting notes", dependsOn: ["author"], outputs: ["notes.md"] },
  ] }, brief);
  expect(extended.tasks.map((task) => task.id)).toEqual(["author", "support"]);
});

test("model, check and brief timeouts reject bad numbers and keep an optional valid timeout", () => {
  expect(validateModels(models, false).queen.timeoutMs).toBeUndefined();
  expect(validateModels({ ...models, queen: { ...models.queen, timeoutMs: 2_500 } }, false).queen.timeoutMs).toBe(2_500);
  expect(validateModels({ ...models, arbiter: { ...models.arbiter, timeoutMs: 2_147_483_647 } }, false).arbiter.timeoutMs).toBe(2_147_483_647);
  for (const timeoutMs of badNumbers) expect(() => validateModels({ ...models, worker: { ...models.worker, timeoutMs: timeoutMs as number } }, false)).toThrow(/Timeout/);
  expect(validateCounselModels(counsel, false).king).toEqual({ client: "omp", model: "openai-codex/gpt-6-luna" });
  expect(validateCounselModels({ ...counsel, sage: { ...counsel.sage, timeoutMs: 900 } }, false).sage).toEqual({ client: "claude", model: "haiku", timeoutMs: 900 });
  for (const timeoutMs of badNumbers) expect(() => validateCounselModels({ ...counsel, queen: { ...counsel.queen, timeoutMs: timeoutMs as number } }, false)).toThrow(/Timeout/);
  const timed = validateBrief({ ...brief, checks: [{ name: "lint", argv: ["bun", "test"], timeoutMs: 1_500 }], timeouts: { checkMs: 4_000 } });
  expect(timed.checks[0]?.timeoutMs).toBe(1_500);
  expect(timed.timeouts).toEqual({ checkMs: 4_000 });
  expect(validateBrief({ ...brief, checks: [{ name: "lint", argv: ["bun", "test"] }] }).checks[0]?.timeoutMs).toBeUndefined();
  expect(validateBrief(brief).timeouts).toBeUndefined();
  expect(() => validateBrief({ ...brief, checks: [{ name: "lint", argv: ["bun", "test"], timeoutMs: Number.NaN }] })).toThrow(/Timeout/);
  expect(() => validateBrief({ ...brief, timeouts: { siblingMs: 0 } })).toThrow(/Timeout/);
  expect(() => validateBrief({ ...brief, timeouts: { nope: 1 } as Brief["timeouts"] })).toThrow(/Unknown stage timeout/);
  const accepted = validateProposal(proposal({ ...brief, checks: [{ name: "lint", argv: ["bun", "test"], timeoutMs: 1_500 }], timeouts: { agentMs: 8_000 } }), sage);
  expect(accepted.brief?.checks[0]?.timeoutMs).toBe(1_500);
  expect(accepted.brief?.timeouts).toEqual({ agentMs: 8_000 });
  expect(() => validateProposal(proposal({ ...brief, checks: [{ name: "lint", argv: ["bun", "test"], timeoutMs: 0 }] }), sage)).toThrow(/Timeout/);
  expect(() => validateProposal(proposal({ ...brief, timeouts: { checkMs: 1.2 } }), sage)).toThrow(/Timeout/);
  const unexpected = proposal(brief) as Proposal;
  unexpected.brief = { ...brief, timeouts: { laterMs: 10 } as Brief["timeouts"] };
  expect(() => validateProposal(unexpected, sage)).toThrow();
});

test("conversation start defaults to native claude and warns while starting another client", async () => {
  const root = project();
  writeFileSync(join(root, "README.md"), "base\n");
  for (const args of [["init", "-b", "main"], ["add", "README.md"], ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "base"]]) {
    const committed = Bun.spawnSync(["/usr/bin/git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (committed.exitCode) throw new Error(committed.stderr.toString() || committed.stdout.toString());
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync("/usr/bin/git", join(bin, "git"));
  const marker = join(root, "invoked");
  for (const name of ["claude", "omp", "codex", "grok"]) {
    const path = join(bin, name);
    writeFileSync(path, `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)}, ${JSON.stringify(name)} + "\\n" + process.argv.slice(1).join("\\n"));\nprocess.exit(0);\n`);
    chmodSync(path, 0o755);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin };
  delete env.HERDR_ENV;
  delete env.HERDR_SOCKET_PATH;
  const run = (args: string[]) => Bun.spawn([process.execPath, launcher, ...args], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  for (const client of ["omp", "codex", "grok"]) {
    if (existsSync(marker)) unlinkSync(marker);
    const started = run(["start", root, "--client", client, "--once", "--model", "haiku"]);
    const [stdout, stderr, exit] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
    expect(exit).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("Warning:");
    expect(stderr).toContain(client);
    expect(readFileSync(marker, "utf8").startsWith(client + "\n")).toBe(true);
  }
  for (const args of [["start", root, "--once", "--model", "haiku"], ["start", root, "--client", "claude", "--once", "--model", "haiku"]]) {
    if (existsSync(marker)) unlinkSync(marker);
    const started = run(args);
    const [stdout, stderr, exit] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
    expect(exit).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
    const invoked = readFileSync(marker, "utf8");
    expect(invoked.startsWith("claude\n")).toBe(true);
    expect(invoked).toContain("--print");
    expect(invoked).toContain("haiku");
  }
});
