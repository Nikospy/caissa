import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { covers, object, text } from "./shared.ts";
import type { WorkPlan } from "./work.ts";
import { jobChanges } from "./workspace.ts";

const TERMINAL_PHASES = new Set(["complete", "triage", "blocked"]);

export type LiveJobSummary = {
  id: string;
  phase: string;
  goal: string;
  outputs: string[];
  committed: string[];
  plannedOverlap: string[];
  committedOverlap: string[];
};

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return "…";
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

function summarizeInstructions(instructions: string): string {
  const firstLine = instructions
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  const sentence = /^(.+?[.!?])(?:\s+|$)/.exec(collapsed)?.[1] ?? collapsed;
  return truncate(sentence, 120);
}

export function siblingTasksSummary(plan: WorkPlan, currentTaskId?: string): string[] {
  return plan.tasks
    .filter((task) => task.id !== currentTaskId)
    .map((task) => {
      const deps = task.dependsOn.length ? ` [po: ${task.dependsOn.join(", ")}]` : "";
      const summary = summarizeInstructions(task.instructions);
      return `- ${task.id} (outputs: ${task.outputs.join(", ")})${deps}: ${summary}`;
    });
}

function readJsonSafe(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function sortUnique(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function scanLiveJobs(
  root: string,
  selfId: string,
  project: string,
  ownOutputs: string[] = [],
): LiveJobSummary[] {
  if (!root || !existsSync(root)) return [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }

  const own = ownOutputs.filter(text);
  const summaries: LiveJobSummary[] = [];

  for (const otherId of entries) {
    if (otherId === selfId) continue;
    const dir = join(root, otherId);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }

    const rawRun = readJsonSafe(join(dir, "run.json"));
    if (!object(rawRun) || !text(rawRun.phase) || TERMINAL_PHASES.has(rawRun.phase)) continue;

    const rawBrief = readJsonSafe(join(dir, "approved", "brief.json"));
    let goal = "";
    let outputs: string[] = [];
    if (object(rawBrief)) {
      if (text(rawBrief.goal)) {
        goal = truncate(rawBrief.goal.replace(/\s+/g, " ").trim(), 100);
      }
      if (Array.isArray(rawBrief.outputs)) {
        outputs = rawBrief.outputs.filter(text);
      }
    }

    const plannedOverlap = sortUnique(
      outputs.filter((other) => own.some((mine) => covers(mine, other) || covers(other, mine))),
    );

    let committed: string[] = [];
    if (object(rawRun.gitBase)) {
      const target = text(rawRun.targetBranch)
        ? rawRun.targetBranch
        : text(rawRun.gitBase.baseBranch)
          ? rawRun.gitBase.baseBranch
          : "";
      if (target) {
        try {
          committed = jobChanges(project, otherId, target);
        } catch {
          committed = [];
        }
      }
    }

    const committedOverlap = sortUnique(
      committed.filter((path) => own.some((mine) => covers(mine, path))),
    );

    summaries.push({
      id: otherId,
      phase: rawRun.phase,
      goal,
      outputs,
      committed,
      plannedOverlap,
      committedOverlap,
    });
  }

  return summaries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function formatLiveJob(job: LiveJobSummary): string {
  const parts: string[] = [`- ${job.id} [${job.phase}]`];
  if (job.goal) parts.push(`cel: ${job.goal}`);
  if (job.outputs.length) parts.push(`outputs: ${job.outputs.join(", ")}`);
  if (job.plannedOverlap.length) parts.push(`KOLIZJA planowanych outputs: ${job.plannedOverlap.join(", ")}`);
  if (job.committedOverlap.length) parts.push(`KOLIZJA commitów: ${job.committedOverlap.join(", ")}`);
  return parts.join(" | ");
}

export function parallelAwarenessBlock(opts: {
  root?: string;
  selfId: string;
  project: string;
  ownOutputs: string[];
  plan?: WorkPlan;
  currentTaskId?: string;
  sourceStatus?: string;
  maxChars?: number;
}): string {
  const siblings = opts.plan ? siblingTasksSummary(opts.plan, opts.currentTaskId) : [];
  const live = opts.root ? scanLiveJobs(opts.root, opts.selfId, opts.project, opts.ownOutputs) : [];
  const dirty = (opts.sourceStatus ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 10);

  if (!siblings.length && !live.length && !dirty.length) return "";

  const sections: string[] = [];
  if (siblings.length) {
    sections.push(
      `Zadania równoległe w tym jobie (nie ruszaj ich outputs bez konieczności):\n${siblings.join("\n")}`,
    );
  }
  if (live.length) {
    sections.push(`Inne aktywne joby Caissy w tym repo:\n${live.map(formatLiveJob).join("\n")}`);
  }
  if (dirty.length) {
    sections.push(`Lokalne niecommitowane zmiany w katalogu celu:\n${dirty.map((d) => `- ${d}`).join("\n")}`);
  }

  const block = `\n\n## Praca równoległa (świadomość kolizji — bez blokowania)\n${sections.join("\n\n")}`;
  return truncate(block, opts.maxChars ?? 2000);
}
