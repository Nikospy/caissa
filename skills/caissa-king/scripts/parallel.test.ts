import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parallelAwarenessBlock, scanLiveJobs, siblingTasksSummary } from "./parallel.ts";
import type { WorkPlan } from "./work.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? tmpdir(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.exitCode}): ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder().decode(result.stdout).trim();
}

function writeFile(root: string, rel: string, content: string) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function writeJob(
  jobsRoot: string,
  id: string,
  run: Record<string, unknown>,
  brief?: { goal?: unknown; outputs?: unknown },
) {
  const dir = join(jobsRoot, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  if (brief !== undefined) {
    mkdirSync(join(dir, "approved"), { recursive: true });
    writeFileSync(join(dir, "approved", "brief.json"), JSON.stringify(brief, null, 2));
  }
}

test("solo clean job returns empty string (zero prompt noise)", () => {
  const jobsRoot = makeTempDir("caissa-parallel-solo-");
  const project = makeTempDir("caissa-parallel-proj-");

  writeJob(jobsRoot, "self-job", { phase: "worker" }, { goal: "Self", outputs: ["src/a.ts"] });
  writeJob(jobsRoot, "done-job", { phase: "complete" }, { goal: "Done", outputs: ["src/a.ts"] });
  writeJob(jobsRoot, "triage-job", { phase: "triage" }, { goal: "Triage", outputs: ["src/a.ts"] });
  writeJob(jobsRoot, "blocked-job", { phase: "blocked" }, { goal: "Blocked", outputs: ["src/a.ts"] });

  const singleTaskPlan: WorkPlan = {
    rationale: "Single task",
    tasks: [{ id: "only", instructions: "Do the thing.", dependsOn: [], outputs: ["src/a.ts"] }],
  };

  expect(
    parallelAwarenessBlock({
      root: jobsRoot,
      selfId: "self-job",
      project,
      ownOutputs: ["src/a.ts"],
      plan: singleTaskPlan,
      currentTaskId: "only",
      sourceStatus: "   \n\n  ",
    }),
  ).toBe("");

  expect(
    parallelAwarenessBlock({
      selfId: "self-job",
      project,
      ownOutputs: ["src/a.ts"],
    }),
  ).toBe("");
});

test("siblingTasksSummary lists sibling tasks with outputs, dependencies, and capped 1-line summary", () => {
  const longInstruction = `   Update   src/api/users.ts with validation rules ${"and details ".repeat(20)}here.\nSecond line ignored.`;
  const plan: WorkPlan = {
    rationale: "Parallel slices plus integration",
    tasks: [
      {
        id: "api",
        instructions: "\n  Edit   src/api/auth.ts for token refresh. Also add more notes here.\nSecond line.",
        dependsOn: [],
        outputs: ["src/api/auth.ts", "src/api/auth.test.ts"],
      },
      {
        id: "ui",
        instructions: "Build settings screen",
        dependsOn: ["api"],
        outputs: ["src/ui/settings.tsx"],
      },
      {
        id: "docs",
        instructions: longInstruction,
        dependsOn: ["api", "ui"],
        outputs: ["README.md"],
        kind: "docs",
      },
    ],
  };

  const forApi = siblingTasksSummary(plan, "api");
  expect(forApi).toHaveLength(2);
  expect(forApi[0]).toBe("- ui (outputs: src/ui/settings.tsx) [po: api]: Build settings screen");
  const docsPrefix = "- docs (outputs: README.md) [po: api, ui]: ";
  expect(forApi[1]!.startsWith(`${docsPrefix}Update src/api/users.ts with validation rules `)).toBe(true);
  const docsSummary = forApi[1]!.slice(docsPrefix.length);
  expect(docsSummary.length).toBeLessThanOrEqual(120);
  expect(docsSummary.endsWith("…")).toBe(true);

  // Without currentTaskId, all tasks are returned; filenames with dots do not prematurely end sentence.
  const all = siblingTasksSummary(plan);
  expect(all).toHaveLength(3);
  expect(all[0]).toBe("- api (outputs: src/api/auth.ts, src/api/auth.test.ts): Edit src/api/auth.ts for token refresh.");
});

test("scanLiveJobs detects planned overlap before commit and committed overlap from git branch while ignoring terminal, self, and corrupt entries", () => {
  const jobsRoot = makeTempDir("caissa-parallel-jobs-");
  const repo = makeTempDir("caissa-parallel-repo-");

  // Initialize isolated git repository on main.
  git(repo, ["init", "-b", "main"]);
  writeFile(repo, "package.json", '{"name":"demo"}\n');
  writeFile(repo, "src/shared/config.ts", "export const v = 1;\n");
  writeFile(repo, "src/other/file.ts", "export const o = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);

  // Another active job ("beta-committed") already committed changes on its task branch.
  git(repo, ["checkout", "-b", "caissa/beta-committed/task-1"]);
  writeFile(repo, "src/shared/config.ts", "export const v = 2;\n");
  writeFile(repo, "src/other/file.ts", "export const o = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "beta changes"]);
  git(repo, ["checkout", "main"]);

  // Active job with targetBranch differing from baseBranch.
  git(repo, ["checkout", "-b", "release"]);
  writeFile(repo, "src/release-only.ts", "export const r = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "release base"]);
  git(repo, ["checkout", "-b", "caissa/gamma-target/integration"]);
  writeFile(repo, "src/shared/extra.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "gamma change"]);
  git(repo, ["checkout", "main"]);

  // 1. Self job (must be ignored)
  writeJob(jobsRoot, "self-job", { phase: "worker", gitBase: { baseSha, baseBranch: "main", sourceStatus: "" } }, {
    goal: "Own work",
    outputs: ["src/shared", "package.json"],
  });

  // 2. Active job BEFORE any commit (no gitBase yet) with planned output overlap (file + nested dir)
  const longGoal = "Refactor   shared   authentication   and   configuration   layer   across   the   entire   application   without   breaking   API";
  writeJob(jobsRoot, "alpha-planned", { phase: "queen" }, {
    goal: longGoal,
    outputs: ["package.json", "src/shared/auth.ts", "docs/notes.md", "package.json"],
  });

  // 3. Active job WITH commits on caissa/beta-committed/task-1
  writeJob(
    jobsRoot,
    "beta-committed",
    { phase: "worker", gitBase: { baseSha, baseBranch: "main", sourceStatus: "" } },
    { goal: "Update shared config", outputs: ["src"] },
  );

  // 4. Active job using targetBranch override and missing brief.json
  writeJob(jobsRoot, "gamma-target", {
    phase: "checks",
    targetBranch: "release",
    gitBase: { baseSha, baseBranch: "main", sourceStatus: "" },
  });

  // 5. Active job pointing to missing git branch + corrupt brief.json (must not throw)
  writeJob(jobsRoot, "delta-missing-git", {
    phase: "setup",
    gitBase: { baseSha, baseBranch: "nonexistent-branch", sourceStatus: "" },
  });
  mkdirSync(join(jobsRoot, "delta-missing-git", "approved"), { recursive: true });
  writeFileSync(join(jobsRoot, "delta-missing-git", "approved", "brief.json"), "{not valid json");

  // 6. Terminal jobs (must be ignored)
  writeJob(jobsRoot, "z-complete", { phase: "complete" }, { goal: "Done", outputs: ["package.json"] });
  writeJob(jobsRoot, "z-triage", { phase: "triage" }, { goal: "Triage", outputs: ["package.json"] });
  writeJob(jobsRoot, "z-blocked", { phase: "blocked" }, { goal: "Blocked", outputs: ["package.json"] });

  // 7. Corrupt run.json, empty dir, and non-directory file (must be ignored without throwing)
  mkdirSync(join(jobsRoot, "corrupt-json"), { recursive: true });
  writeFileSync(join(jobsRoot, "corrupt-json", "run.json"), "{broken");
  mkdirSync(join(jobsRoot, "missing-phase"), { recursive: true });
  writeFileSync(join(jobsRoot, "missing-phase", "run.json"), JSON.stringify({ id: "missing-phase" }));
  mkdirSync(join(jobsRoot, "empty-dir"), { recursive: true });
  writeFileSync(join(jobsRoot, "slots.json"), "[]");

  const results = scanLiveJobs(jobsRoot, "self-job", repo, ["src/shared", "package.json"]);

  // Deterministic sort by id
  expect(results.map((r) => r.id)).toEqual([
    "alpha-planned",
    "beta-committed",
    "delta-missing-git",
    "gamma-target",
  ]);

  // Planned overlap before any commit
  const alpha = results[0]!;
  expect(alpha.phase).toBe("queen");
  expect(alpha.goal.length).toBeLessThanOrEqual(100);
  expect(alpha.goal.endsWith("…")).toBe(true);
  expect(alpha.committed).toEqual([]);
  expect(alpha.committedOverlap).toEqual([]);
  expect(alpha.plannedOverlap).toEqual(["package.json", "src/shared/auth.ts"]);

  // Both planned (broader parent dir "src" covers "src/shared") and committed overlap from git branch
  const beta = results[1]!;
  expect(beta.phase).toBe("worker");
  expect(beta.goal).toBe("Update shared config");
  expect(beta.plannedOverlap).toEqual(["src"]);
  expect(beta.committed).toEqual(["src/other/file.ts", "src/shared/config.ts"]);
  expect(beta.committedOverlap).toEqual(["src/shared/config.ts"]);

  // Corrupt brief & missing git branch never throw
  const delta = results[2]!;
  expect(delta).toEqual({
    id: "delta-missing-git",
    phase: "setup",
    goal: "",
    outputs: [],
    committed: [],
    plannedOverlap: [],
    committedOverlap: [],
  });

  // targetBranch override diffs against release (excludes src/release-only.ts), detects committed overlap without brief
  const gamma = results[3]!;
  expect(gamma.phase).toBe("checks");
  expect(gamma.goal).toBe("");
  expect(gamma.outputs).toEqual([]);
  expect(gamma.committed).toEqual(["src/shared/extra.ts"]);
  expect(gamma.committedOverlap).toEqual(["src/shared/extra.ts"]);

  // Missing root returns [] safely
  expect(scanLiveJobs("", "self-job", repo, ["src/shared"])).toEqual([]);
  expect(scanLiveJobs(join(jobsRoot, "does-not-exist"), "self-job", repo, ["src/shared"])).toEqual([]);
  expect(scanLiveJobs(join(jobsRoot, "slots.json"), "self-job", repo, ["src/shared"])).toEqual([]);
});

test("parallelAwarenessBlock renders siblings, live jobs with explicit collision markers, and dirty status capped to 10 lines", () => {
  const jobsRoot = makeTempDir("caissa-parallel-block-");
  const repo = makeTempDir("caissa-parallel-block-repo-");

  git(repo, ["init", "-b", "main"]);
  writeFile(repo, "src/app.ts", "export const app = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "caissa/other-job/task-1"]);
  writeFile(repo, "src/app.ts", "export const app = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "edit app"]);
  git(repo, ["checkout", "main"]);

  writeJob(
    jobsRoot,
    "other-job",
    { phase: "worker", gitBase: { baseSha, baseBranch: "main", sourceStatus: "" } },
    { goal: "Add telemetry", outputs: ["src/app.ts", "src/telemetry.ts"] },
  );

  const plan: WorkPlan = {
    rationale: "Two tasks",
    tasks: [
      { id: "self-task", instructions: "Implement core", dependsOn: [], outputs: ["src/app.ts"] },
      { id: "peer-task", instructions: "Implement UI", dependsOn: ["self-task"], outputs: ["src/ui.ts"] },
    ],
  };

  const dirtyLines = Array.from({ length: 14 }, (_, i) => ` M dirty-${i + 1}.ts`);
  const sourceStatus = `\n${dirtyLines.join("\n")}\n   \n`;

  const block = parallelAwarenessBlock({
    root: jobsRoot,
    selfId: "current-job",
    project: repo,
    ownOutputs: ["src/app.ts"],
    plan,
    currentTaskId: "self-task",
    sourceStatus,
  });

  expect(block.startsWith("\n\n## Praca równoległa (świadomość kolizji — bez blokowania)\n")).toBe(true);
  expect(block).toContain("Zadania równoległe w tym jobie (nie ruszaj ich outputs bez konieczności):");
  expect(block).toContain("- peer-task (outputs: src/ui.ts) [po: self-task]: Implement UI");
  expect(block).not.toContain("- self-task ");

  expect(block).toContain("Inne aktywne joby Caissy w tym repo:");
  expect(block).toContain("other-job [worker]");
  expect(block).toContain("cel: Add telemetry");
  expect(block).toContain("outputs: src/app.ts, src/telemetry.ts");
  expect(block).toContain("KOLIZJA planowanych outputs: src/app.ts");
  expect(block).toContain("KOLIZJA commitów: src/app.ts");

  expect(block).toContain("Lokalne niecommitowane zmiany w katalogu celu:");
  expect(block).toContain("- M dirty-1.ts");
  expect(block).toContain("- M dirty-10.ts");
  expect(block).not.toContain("dirty-11.ts");
});

test("parallelAwarenessBlock honors maxChars cap cleanly", () => {
  const project = makeTempDir("caissa-parallel-cap-");
  const plan: WorkPlan = {
    rationale: "Many tasks",
    tasks: Array.from({ length: 8 }, (_, i) => ({
      id: `task-${i + 1}`,
      instructions: `Detailed work item ${i + 1} touching module ${i + 1} with extended description for length testing`,
      dependsOn: i > 0 ? [`task-${i}`] : [],
      outputs: [`src/module-${i + 1}/index.ts`, `src/module-${i + 1}/index.test.ts`],
    })),
  };

  const dirty = Array.from({ length: 10 }, (_, i) => `M src/very-long-directory-name-${i}/component-${i}.tsx`).join("\n");

  const capped = parallelAwarenessBlock({
    selfId: "job-1",
    project,
    ownOutputs: ["src/own.ts"],
    plan,
    sourceStatus: dirty,
    maxChars: 220,
  });

  expect(capped.length).toBeLessThanOrEqual(220);
  expect(capped.endsWith("…")).toBe(true);

  // Default 2000 cap also enforced when output would exceed 2000 chars
  const jobsRoot = makeTempDir("caissa-parallel-cap-jobs-");
  for (let i = 0; i < 15; i++) {
    writeJob(
      jobsRoot,
      `live-job-${String(i).padStart(2, "0")}`,
      { phase: "worker" },
      {
        goal: `Goal number ${i} with enough detail to push the total parallel awareness block well past two thousand characters`,
        outputs: [`src/feature-${i}/service.ts`, `src/feature-${i}/controller.ts`, "src/own.ts"],
      },
    );
  }
  const defaultCapped = parallelAwarenessBlock({
    root: jobsRoot,
    selfId: "job-1",
    project,
    ownOutputs: ["src/own.ts"],
    plan,
    sourceStatus: dirty,
  });
  expect(defaultCapped.length).toBeLessThanOrEqual(2000);
  expect(defaultCapped.endsWith("…")).toBe(true);

  expect(
    parallelAwarenessBlock({
      selfId: "job-1",
      project,
      ownOutputs: ["src/own.ts"],
      plan,
      maxChars: 0,
    }),
  ).toBe("");
});
