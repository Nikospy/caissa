import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LedgerEntry } from "./ledger.ts";
import { caissaHome, object } from "./shared.ts";
import { jobStateRoot } from "./workspace.ts";

const DAY = 86_400_000;
const WT_LIMIT = 500;

const seconds = (row: LedgerEntry) => Object.values(row.stages ?? {}).reduce((sum, value) => sum + value, 0);
const cost = (row: LedgerEntry) => (typeof row.tokens?.costUsd === "number" ? row.tokens.costUsd : 0);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`);
const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// Konsultacja czekająca na gracza to nie job bez complete (T428): „go” mogło pójść pod nowym id.
const waiting = (row: LedgerEntry) => row.result === "awaiting-go" || row.result === "needs-decision";

function stats(rows: LedgerEntry[]) {
  const jobs = rows.filter((row) => !waiting(row)), paused = rows.filter(waiting);
  const open = jobs.filter((row) => row.result !== "complete");
  const costed = (rows: LedgerEntry[]) => rows.filter((row) => typeof row.tokens?.costUsd === "number");
  const reasons = new Map<string, number>();
  for (const row of open) for (const text of [row.reason, row.problem]) {
    if (text) reasons.set(text.replace(/\s+/g, " ").trim(), (reasons.get(text.replace(/\s+/g, " ").trim()) ?? 0) + 1);
  }
  return {
    count: jobs.length,
    complete: jobs.length ? 1 - open.length / jobs.length : null,
    hours: share(sum(open.map(seconds)), sum(jobs.map(seconds))),
    cost: share(sum(costed(open).map(cost)), sum(costed(jobs).map(cost))),
    median: median(jobs.map(seconds)),
    reasons,
    waiting: `${paused.length} (${minutes(sum(paused.map(seconds)))})`,
  };
}

function top(reasons: Map<string, number>): string {
  const list = [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([text, count]) => `${text.length > 60 ? text.slice(0, 57) + "…" : text} ${count}`);
  return list.length ? list.join("; ") : "brak";
}

const minutes = (value: number | null) => (value === null ? "—" : `${Math.round(value / 60)} min`);

function slowestChecks(jobs: LedgerEntry[]): { line: string; missing: number; absent: number } {
  const durations = new Map<string, number[]>();
  const roots = new Map<string, string | null>();
  let missing = 0;
  for (const row of jobs) {
    if (!roots.has(row.repo)) {
      try { roots.set(row.repo, jobStateRoot(row.repo)); } catch { roots.set(row.repo, null); }
    }
    const root = roots.get(row.repo);
    if (!root) continue;
    const evidence = join(root, row.id, "evidence");
    let files: string[] = [];
    try { files = readdirSync(evidence).filter((name) => /^checks-.*\.json$/.test(name)); } catch { /* no checks */ }
    for (const file of files) {
      let rows: unknown;
      try { rows = JSON.parse(readFileSync(join(evidence, file), "utf8")); } catch { continue; }
      if (!Array.isArray(rows)) continue;
      for (const check of rows) {
        if (!object(check) || typeof check.name !== "string") continue;
        if (typeof check.durationMs !== "number") { missing++; continue; }
        durations.set(check.name, [...(durations.get(check.name) ?? []), check.durationMs]);
      }
    }
  }
  const slowest = [...durations].map(([name, values]) => ({ name, median: median(values)!, rows: values.length }))
    .sort((a, b) => b.median - a.median).slice(0, 3)
    .map((check) => `${check.name} ${Math.round(check.median / 1000)} s (${check.rows} wierszy)`);
  return { line: slowest.length ? slowest.join("; ") : "brak", missing, absent: [...roots.values()].filter((root) => root === null).length };
}

function worktrees(): number {
  try { return readdirSync(join(caissaHome(), "wt"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).length; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

// Compares the last `days` days with the `days` before them; only the latest row per (repo, id) counts.
export function buildReport(entries: LedgerEntry[], now: number, days: number): { text: string; exceeded: boolean } {
  const latest = new Map<string, LedgerEntry>();
  for (const row of entries) latest.set(JSON.stringify([row.repo, row.id]), row);
  const current: LedgerEntry[] = [], previous: LedgerEntry[] = [];
  for (const row of latest.values()) {
    const age = now - Date.parse(row.date);
    if (!(age >= 0)) continue;
    if (age < days * DAY) current.push(row);
    else if (age < 2 * days * DAY) previous.push(row);
  }
  const was = stats(previous), is = stats(current);
  const exceeded: string[] = [];
  if (was.count && is.count) {
    const dropped = (was.complete! - is.complete!) * 100;
    if (dropped >= 10 - 1e-9) exceeded.push(`udział complete spadł o ${Math.round(dropped)} pp (${percent(was.complete)} → ${percent(is.complete)})`);
    const grew = ((is.hours ?? 0) - (was.hours ?? 0)) * 100;
    if (was.hours !== null && is.hours !== null && grew >= 10 - 1e-9) exceeded.push(`udział godzin bez complete wzrósł o ${Math.round(grew)} pp (${percent(was.hours)} → ${percent(is.hours)})`);
    for (const [text, count] of is.reasons) {
      if (count >= 2 && !was.reasons.has(text)) exceeded.push(`nowy powód „${text.length > 60 ? text.slice(0, 57) + "…" : text}” ×${count}`);
    }
  }
  const directories = worktrees();
  if (directories > WT_LIMIT) exceeded.push(`katalogów w wt ${directories} (próg ${WT_LIMIT})`);
  const checks = slowestChecks(current);
  const day = (time: number) => new Date(time).toISOString().slice(0, 10);
  const row = (name: string, now: string, before: string) => `| ${name} | ${now} | ${before} |`;
  const text = [
    `Progi: ${exceeded.length ? exceeded.join("; ") : "brak"}`,
    "",
    `# Księga: ostatnie ${days} dni (${day(now - days * DAY)} – ${day(now)}) vs poprzednie ${days}`,
    "",
    "| | teraz | poprzednio |",
    "|---|---|---|",
    row("joby", String(is.count), String(was.count)),
    row("udział complete", percent(is.complete), percent(was.complete)),
    row("godziny bez complete", percent(is.hours), percent(was.hours)),
    row("koszt bez complete", percent(is.cost), percent(was.cost)),
    row("mediana czasu joba", minutes(is.median), minutes(was.median)),
    row("konsultacje bez wykonania pod tym ID (nie wliczone)", is.waiting, was.waiting),
    "",
    `Powody bez complete, teraz: ${top(is.reasons)}`,
    `Powody bez complete, poprzednio: ${top(was.reasons)}`,
    `Najwolniejsze checki (mediana): ${checks.line}`,
    `Wiersze checków bez durationMs (pominięte): ${checks.missing}`,
    `Repo bez stanu na dysku (checki pominięte): ${checks.absent}`,
    `Katalogi w wt: ${directories}`,
  ].join("\n");
  return { text, exceeded: exceeded.length > 0 };
}
