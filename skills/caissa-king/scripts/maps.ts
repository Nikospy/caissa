// T123 maps epilog (variant A, player 2026-10-25): after PASS and before the fast-forward the controller refreshes git statistics by script
// and, when the job diff touches what the maps describe, a pawn on the worker model (references/pawn.md) updates them on the candidate.
// The controller checks the path allowlist instead of the arbiter (workspace.ts assertMapsCommits).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { readProjectText } from "./direction.ts";
import { capabilityMatches } from "./shared.ts";
import type { WorkerNoteSummary } from "./work.ts";

export type MapsMode = "full" | "incremental";
export const mapsSchema = {
  type: "object", additionalProperties: false, required: ["status", "report"],
  properties: { status: { type: "string", enum: ["ready", "blocked"] }, report: { type: "string", minLength: 1 } },
} as const;

// Map commits: "maps:" from the epilog, "mapy:" from the first maps built by hand in client-app (2a78f4c, 4cdda69, 5546060).
const mapsSubject = /^(maps|mapy):/i;
const mapTexts = ["context/map/repo-map.md", "context/domain/domain-distillation.md", "context/domain/glossary.md", "AGENTS.md"];
const mapFiles = /^(AGENTS\.md|context\/map\/(repo-map\.md|capabilities\.tsv|evidence\/.+)|context\/domain\/(domain-distillation\.md|glossary\.md|evidence\/.+))$/;
// Archive stamps exactly as the skills write them: repo-map YYYY-MM-DD[-N] (SKILL.md:68-69), distillation YYYY-MM-DD-HHMM (SKILL.md:66).
const repoArchive = /^context\/archive\/\d{4}-\d{2}-\d{2}(-\d+)?-repo-map\/.+$/;
const skillArchive = /^context\/archive\/(\d{4}-\d{2}-\d{2}(-\d+)?-repo-map|\d{4}-\d{2}-\d{2}-\d{4}-domain-distillation)\/.+$/;

const git = (cwd: string, args: string[]) => spawnSync("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const statsSubject = "maps: statystyki gita (skrypt Caissy)";
const skill = (name: string) => join(process.env.HOME || homedir(), ".claude/skills", name);

export function lastMapsCommit(project: string, ref: string): string | undefined {
  return git(project, ["log", "-1", "-E", "-i", `--grep=${mapsSubject.source}`, "--format=%H", ref]).stdout.trim() || undefined;
}

// Pawn commits ("maps:" without the controller's statistics commits) since the last full build: the newest commit adding a file of a repo-map skill archive
// (10x-repo-map --replace) or context/map/repo-map.md, whichever is later (a map deleted and built anew counts from the new one). They are what grows the map prose.
const fullEvery = 10;
export function pawnCommitsSinceFull(project: string, ref: string): number {
  const added = git(project, ["log", "--diff-filter=A", "--name-only", "--format=@%H", ref, "--", "context/archive", "context/map/repo-map.md"]).stdout.split("\n@").filter(Boolean);
  const last = added.find((block) => block.split("\n").slice(1).some((path) => path === "context/map/repo-map.md" || repoArchive.test(path)))?.replace(/^@/, "").split("\n")[0];
  const subjects = git(project, ["log", "--format=%s", last ? `${last}..${ref}` : ref]).stdout.split("\n");
  return subjects.filter((subject) => mapsSubject.test(subject) && subject !== statsSubject).length;
}

// Full on request, after a rejected full, every fullEvery pawn commits (the controller sees that moment; the king cannot know a job is a milestone's last),
// or when the incremental base is missing: no map commit before the job or no capabilities.tsv.
export function mapsScope(project: string, expectedHead: string, candidate: string, requested: "full" | undefined, pendingFull: boolean): { mode: MapsMode; from?: string } | undefined {
  if (requested === "full") return { mode: "full" };
  const has = (path: string) => git(project, ["cat-file", "-e", `${candidate}:${path}`]).status === 0;
  if (!has("context/map/repo-map.md") && !has("context/domain/domain-distillation.md")) return;
  const from = lastMapsCommit(project, expectedHead);
  return pendingFull || !from || !has("context/map/capabilities.tsv") || pawnCommitsSinceFull(project, expectedHead) >= fullEvery ? { mode: "full" } : { mode: "incremental", from };
}

export function mapsAllowed(mode: MapsMode): (path: string, status: string) => boolean {
  return (path, status) => mapFiles.test(path) || (mode === "full" && status === "A" && skillArchive.test(path));
}

// capabilities.tsv as pattern → capability id; a missing, linked, oversized or unreadable file is no inventory, never a throw in dispatch.
function patterns(tree: string): [string, string][] {
  const inventory = readProjectText(tree, "context/map/capabilities.tsv", 256 * 1024) ?? "";
  return inventory.split("\n").map((line) => line.split("\t")).filter((row) => row.length >= 2 && !!row[0]?.trim() && !row[0].startsWith("#")).map(([pattern, id]) => [pattern!.trim(), id!.trim()] as [string, string]);
}

function capability(rows: [string, string][], path: string): string | undefined {
  const globs = rows.filter(([pattern]) => pattern.includes("*") && capabilityMatches(pattern, path));
  const prefixes = rows.filter(([pattern]) => !pattern.includes("*") && capabilityMatches(pattern, path));
  return [...(globs.length ? globs : prefixes)].sort((a, b) => b[0].length - a[0].length)[0]?.[1];
}

// Patterns only, for the worker's map reminder (CAISSA_MAP_REMINDER).
export function capabilityPatterns(tree: string): string[] {
  return patterns(tree).map(([pattern]) => pattern);
}

// The pawn runs only for job paths the maps name (the path or its directory) or that no capability covers; everything else is statistics.
export function mapsHits(tree: string, from: string, candidate: string): string[] {
  const rows = patterns(tree);
  const texts = mapTexts.filter((path) => existsSync(join(tree, path))).map((path) => readFileSync(join(tree, path), "utf8"));
  const changed = git(tree, ["diff", "--name-only", "--no-renames", from, candidate]).stdout.split("\n").filter((path) => path && !mapFiles.test(path));
  const named = (text: string, name: string) => new RegExp(`(^|[^\\w./-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w./-])`).test(text);
  return changed.filter((path) => !capability(rows, path) || texts.some((text) => named(text, path) || (path.includes("/") && named(text, path.slice(0, path.lastIndexOf("/") + 1)))));
}

const level = (value: number, all: number[]) => {
  const sorted = [...all].sort((a, b) => a - b);
  return value > 0 && value >= sorted[Math.floor(sorted.length * 2 / 3)]! ? "H" : value > 0 && value >= sorted[Math.floor(sorted.length / 3)]! ? "M" : "L";
};

type CapabilityStats = { id: string; commits: number; changes: number; fixes: number; reverts: number; change: string; fix: string; trend: string };
// Fix subjects in Polish and English; word starts only, so "debug" and "fixtures" do not count (Opus council, client-app-test 586a780: 0% everywhere).
const fixSubject = /(^|[^\p{L}\p{N}])(napraw|poprawk|błęd|błąd|bug(s|fix)?\b|fix(e[sd]|ing)?\b|hotfix|revert|regres)/iu;

// Git signals of the Terrain table recomputed by script: change (activity + trend) and fix pressure, as the 10x-repo-map history brief counts them.
// The window starts at the first commit when the history is shorter than it, and the buckets follow that span (5 days of history: daily buckets, not quarters).
export function mapStats(tree: string, now = Date.now()): { window: string; rows: CapabilityStats[] } | undefined {
  const rows = patterns(tree);
  if (!rows.length) return;
  const header = existsSync(join(tree, "context/map/repo-map.md")) ? /^history_window:\s*(\S+?)\.\./m.exec(readFileSync(join(tree, "context/map/repo-map.md"), "utf8"))?.[1] : undefined;
  const since = header && !Number.isNaN(Date.parse(header)) ? header : new Date(now - 365 * 864e5).toISOString().slice(0, 10);
  const log = git(tree, ["log", `--since=${since}`, "--no-merges", "--name-status", "-M", "--format=@%H%x09%aI%x09%s"]);
  if (log.status !== 0) throw new Error(`git log: ${log.stderr.trim()}`);
  const commits = log.stdout.split("\n@").filter(Boolean).map((block) => {
    const [head, ...files] = block.replace(/^@/, "").split("\n");
    const [, date, subject = ""] = head!.split("\t");
    return { date: Date.parse(date!), subject, paths: files.filter(Boolean).map((line) => line.split("\t").slice(1)) };
  }).filter((commit) => !mapsSubject.test(commit.subject));
  const start = Math.max(Date.parse(since), Math.min(now, ...commits.map((commit) => commit.date)));
  const days = (now - start) / 864e5;
  const [unit, bucketDays] = days >= 274 ? ["kwartał", 91.3] : days >= 91 ? ["miesiąc", 30.44] : days >= 21 ? ["tydzień", 7] : ["dzień", 1];
  const buckets = Math.max(1, Math.ceil(days / bucketDays));
  const stats = new Map<string, { commits: number; changes: number; fixes: number; reverts: number; series: number[] }>();
  let unmapped = 0, total = 0;
  for (const commit of commits) {
    const touched = new Map<string, number>();
    for (const paths of commit.paths) {
      total++;
      const ids = new Set(paths.map((path) => capability(rows, path)).filter((id): id is string => !!id));
      if (!ids.size) unmapped++;
      for (const id of ids) touched.set(id, (touched.get(id) ?? 0) + 1);
    }
    const bucket = Math.min(buckets - 1, Math.max(0, Math.floor((commit.date - start) / (bucketDays * 864e5))));
    for (const [id, changes] of touched) {
      const row = stats.get(id) ?? { commits: 0, changes: 0, fixes: 0, reverts: 0, series: Array(buckets).fill(0) };
      row.commits++; row.changes += changes; row.series[bucket]!++;
      if (fixSubject.test(commit.subject)) row.fixes++;
      if (/^revert\b/i.test(commit.subject)) row.reverts++;
      stats.set(id, row);
    }
  }
  const ids = [...new Set(rows.map(([, id]) => id))];
  const stat = (id: string) => stats.get(id) ?? { commits: 0, changes: 0, fixes: 0, reverts: 0, series: Array(buckets).fill(0) };
  const trend = (series: number[]) => {
    const half = Math.floor(series.length / 2), early = series.slice(0, half).reduce((a, b) => a + b, 0), late = series.slice(series.length - half).reduce((a, b) => a + b, 0);
    return !half || early + late === 0 ? "constant" : late >= 1.5 * early ? "rising" : late <= early / 1.5 ? "fading" : "constant";
  };
  const activity = ids.map((id) => stat(id).changes), shares = ids.map((id) => stat(id).commits ? stat(id).fixes / stat(id).commits : 0);
  return {
    window: `${new Date(start).toISOString().slice(0, 10)}..HEAD, kubełek ${unit} (${buckets}), ${commits.length} commitów bez commitów map, bez capability ${total ? Math.round(100 * unmapped / total) : 0}% zmian plików`,
    rows: ids.map((id, index) => {
      const row = stat(id);
      return { id, commits: row.commits, changes: row.changes, fixes: row.fixes, reverts: row.reverts, change: level(row.changes, activity), fix: level(shares[index]!, shares), trend: trend(row.series) };
    }),
  };
}

const importSpec = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
// Reach from the runtime import graph (import type vanishes at build): per capability the edges in from other capabilities, how many capabilities they come from,
// and the edges out. Files map to capabilities through the same patterns as mapStats; undefined without capabilities.tsv or tracked TS/JS.
export function mapGraph(tree: string): { edges: number; rows: { id: string; dependents: number; inbound: number; outbound: number }[] } | undefined {
  const rows = patterns(tree), files = new Set(git(tree, ["ls-files"]).stdout.split("\n").filter(Boolean));
  const code = [...files].filter((path) => /\.(ts|tsx|astro|mjs|js)$/.test(path) && !/\.test\.tsx?$|\.d\.ts$/.test(path) && existsSync(join(tree, path)));
  if (!rows.length || !code.length) return;
  const tsconfig = existsSync(join(tree, "tsconfig.json")) ? readFileSync(join(tree, "tsconfig.json"), "utf8") : "";
  const alias = /"@\/\*"\s*:\s*\[\s*"(?:\.\/)?([^"*]*)\*?"/.exec(tsconfig)?.[1] ?? "src/";
  const resolve = (from: string, spec: string) => {
    const base = spec.startsWith("@/") ? alias + spec.slice(2) : normalize(join(dirname(from), spec));
    return [base, ...[".ts", ".tsx", ".astro", ".mjs", ".js", "/index.ts", "/index.tsx"].map((ext) => base + ext), base.replace(/\.js$/, ".ts")].find((path) => files.has(path));
  };
  const links: [string, string][] = [];
  let edges = 0;
  for (const path of code) for (const match of readFileSync(join(tree, path), "utf8").matchAll(importSpec)) {
    const spec = match[3] ?? match[4]!, target = !match[2] && /^(\.|@\/)/.test(spec) ? resolve(path, spec) : undefined;
    if (!target || target === path) continue;
    edges++;
    const from = capability(rows, path), to = capability(rows, target);
    if (from && to && from !== to) links.push([from, to]);
  }
  const ids = [...new Set(code.map((path) => capability(rows, path)).filter((id): id is string => !!id))];
  return { edges, rows: ids.map((id) => {
    const inbound = links.filter(([, to]) => to === id);
    return { id, dependents: new Set(inbound.map(([from]) => from)).size, inbound: inbound.length, outbound: links.filter(([from]) => from === id).length };
  }) };
}

// The numbers go into the Terrain columns the skill wrote (change, fix pressure, trend), so the map has one figure per capability, not a second table beside it.
// Other columns, the * shared-cause mark and prose stay; one line under the table says what the script refreshed.
export function writeTerrain(text: string, stats: NonNullable<ReturnType<typeof mapStats>>, graph?: ReturnType<typeof mapGraph>): string {
  const lines = text.replace(/\n*<!-- caissa:stats -->[\s\S]*?<!-- \/caissa:stats -->\n?/, "\n").split("\n");
  const heading = lines.findIndex((line) => /^##\s+(Teren|Terrain)\s*$/i.test(line));
  const first = lines.findIndex((line, index) => index > heading && line.startsWith("|"));
  if (heading < 0 || first < 0) return text;
  const cells = (line: string) => line.replace(/^\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/);
  const header = cells(lines[first]!).map((cell) => cell.trim().toLowerCase());
  const column = (names: RegExp) => header.findIndex((cell) => names.test(cell));
  const change = column(/^(zmiana|change)$/), fix = column(/^(poprawki|fix pressure|fixes)$/), trendColumn = column(/^trend$/), reach = graph ? column(/^(zasięg|reach)$/) : -1;
  if (change < 0 && fix < 0 && trendColumn < 0 && reach < 0) return text;
  const inbound = graph?.rows.map((entry) => entry.inbound) ?? [];
  let last = first + 1;
  for (let index = first + 2; index < lines.length && lines[index]!.startsWith("|"); index++, last++) {
    const row = cells(lines[index]!), id = row[0]!.replace(/[*`]/g, "").trim(), found = stats.rows.find((entry) => entry.id === id), linked = graph?.rows.find((entry) => entry.id === id);
    const mark = (old: string | undefined, value: string) => ` ${value.replace(/^([HML])/, `$1${/^\s*\**[HML](\*)(?!\*)/.exec(old ?? "")?.[1] ?? ""}`)} `;
    if (found && change >= 0) row[change] = mark(row[change], `${found.change} (${found.changes})`);
    if (found && fix >= 0) row[fix] = mark(row[fix], `${found.fix} (${found.fixes}/${found.commits}${found.reverts ? `, reverty ${found.reverts}` : ""})`);
    if (found && trendColumn >= 0) row[trendColumn] = ` ${found.trend} `;
    if (linked && reach >= 0) row[reach] = mark(row[reach], `${level(linked.inbound, inbound)} (wchodzi ${linked.inbound} z ${linked.dependents} możliwości, wychodzi ${linked.outbound})`);
    if (!found && !linked) continue;
    lines[index] = `|${row.join("|")}|`;
  }
  const note = graph && reach >= 0 ? `_Zmiana, Poprawki, Trend i Zasięg przeliczył skrypt Caissy: ${stats.window}, graf importów ${graph.edges} krawędzi._` : `_Zmiana, Poprawki i Trend przeliczył skrypt Caissy: ${stats.window}._`;
  const previous = lines.findIndex((line) => /^_Zmiana, Poprawki.* przeliczył skrypt Caissy/.test(line));
  if (previous >= 0) lines[previous] = note;
  else lines.splice(last + 1, 0, "", note);
  return lines.join("\n");
}

// The controller writes the statistics and commits them itself; no model is needed for numbers.
export function commitStats(tree: string, runId: string): void {
  const path = join(tree, "context/map/repo-map.md"), stats = mapStats(tree);
  if (!stats || !existsSync(path)) return;
  const text = readFileSync(path, "utf8"), next = writeTerrain(text, stats, mapGraph(tree));
  if (next === text) return;
  writeFileSync(path, next);
  for (const args of [["add", "context/map/repo-map.md"], ["-c", "user.name=Caissa", "-c", "user.email=caissa@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", statsSubject, "-m", runId]]) {
    const result = git(tree, args);
    if (result.status !== 0) throw new Error(`git ${args.at(-4) ?? args[0]}: ${result.stderr.trim()}`);
  }
}

export function hasWorkerMapNotes(workerNotes: WorkerNoteSummary[] = []): boolean {
  return workerNotes.some((entry) => entry.notes.length > 0);
}

function formatWorkerNotesBlock(workerNotes?: WorkerNoteSummary[]): string | undefined {
  if (!workerNotes?.length) return undefined;
  const relevant = workerNotes.filter((entry) => entry.notes.length > 0 || entry.report.trim().length > 0);
  if (!relevant.length) return undefined;
  const header = "Kontekst od workerów (zweryfikuj w kodzie przed wpisaniem do map; lekcji nadal nie dopisujesz do lessons.md):";
  const lines = [header];
  let used = header.length;
  const cap = 1200;
  for (const entry of relevant) {
    const parts: string[] = [];
    if (entry.notes.length > 0) parts.push(`notatki: ${entry.notes.join("; ")}`);
    if (entry.report.trim()) parts.push(`raport: ${entry.report.trim()}`);
    const line = `- ${entry.task}: ${parts.join(" | ")}`;
    if (used + 1 + line.length <= cap) {
      lines.push(line);
      used += 1 + line.length;
    } else {
      const remaining = cap - used - 1;
      if (remaining > 24) lines.push(line.slice(0, remaining - 1).trimEnd() + "…");
      break;
    }
  }
  return lines.join("\n");
}

// Only data for references/pawn.md: mode, range, allowed paths and the skill files to follow.
export function mapsTask(mode: MapsMode, from: string | undefined, candidate: string, hits: string[], runId: string, workerNotes?: WorkerNoteSummary[]): string {
  const paths = `Dozwolone ścieżki: AGENTS.md w korzeniu (bez zagnieżdżonych), context/map/{repo-map.md,capabilities.tsv,evidence/**}, context/domain/{domain-distillation.md,glossary.md,evidence/**}${mode === "full" ? ", nowe katalogi archiwum skilli context/archive/<stamp>-repo-map/ i context/archive/<stamp>-domain-distillation/" : ""}. Każda inna ścieżka odrzuca cały commit.`;
  const incrementalHits = hits.length === 0 && hasWorkerMapNotes(workerNotes)
    ? "Ścieżki z diffu bez bezpośredniego trafienia w prozie map, ale workerzy zgłosili notatki do map — sprawdź diff i notatki."
    : `Ścieżki, które mapy nazywają albo których nie pokrywa capabilities.tsv: ${hits.join(", ")}.`;
  const notesBlock = formatWorkerNotesBlock(workerNotes);
  return [
    `Job: ${runId}. Kandydat: ${candidate}.`,
    mode === "full"
      ? `Tryb: pełna przebudowa. Kolejno: ${skill("10x-repo-map")}/SKILL.md z --replace, potem skopiuj context/map/.work/capabilities.tsv do context/map/capabilities.tsv; ${skill("10x-domain-distillation")}/SKILL.md z --replace; ${skill("10x-agents-md")}/SKILL.md ścieżką Update dla AGENTS.md w korzeniu.`
      : `Tryb: przyrost. Zakres: git diff --name-only ${from}..${candidate}. ${incrementalHits} Formaty: ${skill("10x-repo-map")}/references/report.md, ${skill("10x-domain-distillation")}/references/report.md i SKILL.md (glossary), ${skill("10x-agents-md")}/SKILL.md (Update). Nową ścieżkę bez capability dopisz do context/map/capabilities.tsv.`,
    paths,
    "AGENTS.md nie każe agentom edytować map: jego sekcja o mapach mówi, że context/map i context/domain aktualizuje epilog Caissy po jobie.",
    ...(notesBlock ? [notesBlock] : []),
    `Zwróć wyłącznie JSON: ${JSON.stringify(mapsSchema)}`,
  ].join("\n");
}

export function lessonCandidatesSection(opts: {
  attempt: number;
  hadTargetConflict?: boolean;
  outOfScope?: string[];
  workerNotes?: WorkerNoteSummary[];
  lessonsTotalWords?: number;
  lessonsBudget?: number;
}): string[] {
  const bullets: string[] = [];
  if (opts.attempt >= 1) {
    bullets.push(`- Poprawka FAIL→PASS (rundy: ${opts.attempt + 1}): sprawdź, czy przyczyna awarii wymaga trwałej zasady.`);
  }
  if (opts.hadTargetConflict) {
    bullets.push("- Konflikt z celem w trakcie lądowania.");
  }
  const scopePaths = [...new Set((opts.outOfScope ?? []).map((p) => p.trim()).filter(Boolean))];
  if (scopePaths.length > 0) {
    const listed = scopePaths.slice(0, 8).join(", ") + (scopePaths.length > 8 ? ` (+${scopePaths.length - 8})` : "");
    bullets.push(`- Zmiany poza zakresem głównym: ${listed}`);
  }
  const noted = (opts.workerNotes ?? []).filter((entry) => entry.notes.length > 0);
  if (noted.length > 0) {
    const items = noted.map((entry) => `${entry.task}: ${entry.notes.join("; ")}`).join(" | ");
    bullets.push(`- Notatki workerów: ${items}`);
  }
  if (opts.lessonsTotalWords && opts.lessonsBudget && opts.lessonsTotalWords > opts.lessonsBudget) {
    bullets.push(`- context/foundation/lessons.md ma ${opts.lessonsTotalWords} słów (powyżej budżetu ${opts.lessonsBudget}) — rozważ przycięcie przez 10x-lesson.`);
  }
  if (!bullets.length) return [];
  return [
    "",
    "## Kandydaci do zasad i map (lessons.md / AGENTS.md)",
    ...bullets,
    "_Filtr przed zapisem (10x-lesson): czy zdanie będzie prawdziwe za miesiąc bez SHA i czy brak tej zasady kosztował realny czas?_",
  ];
}

export function mapsChanged(project: string, from: string, to: string): string[] {
  return git(project, ["diff", "--name-only", "--no-renames", from, to]).stdout.split("\n").filter(Boolean);
}
