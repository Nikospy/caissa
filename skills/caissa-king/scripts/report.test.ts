import "./test-home.ts";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerEntry } from "./ledger.ts";
import { ledgerMain } from "./ledger.ts";
import { buildReport } from "./report.ts";
import { jobStateRoot } from "./workspace.ts";

const roots: string[] = [];
const savedHome = process.env.CAISSA_HOME;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 25, 12); // południe UTC: ta sama data lokalna w każdej strefie

afterEach(() => {
  process.env.CAISSA_HOME = savedHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function row(repo: string, id: string, ageDays: number, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    key: `${id}-${ageDays}`, date: new Date(NOW - ageDays * DAY).toISOString(), repo, id, result: "complete",
    models: [], tools: [], skills: [], mcp: [], addons: [], stages: {}, rounds: 1, calls: 1,
    player: {}, tokens: { input: null, output: null, costUsd: null }, reason: null, problem: null, ...extra,
  };
}

function gitRepo(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  const run = (args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", path, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  writeFileSync(join(path, "README.md"), "x\n");
  run(["init", "-b", "main"]);
  run(["add", "."]);
  run(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "x"]);
  return path;
}

function fixture(entries: LedgerEntry[], checks: { repo: string; id: string; rows: { name: string; durationMs?: number }[] }[] = [], wtDirs = 0): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-raport-"));
  roots.push(root);
  const home = join(root, ".caissa");
  process.env.CAISSA_HOME = home;
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "ksiega.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  for (const group of checks) {
    const evidence = join(jobStateRoot(group.repo), group.id, "evidence");
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "checks-0.json"), JSON.stringify(group.rows));
  }
  if (wtDirs) {
    mkdirSync(join(home, "wt"), { recursive: true });
    for (let index = 0; index < wtDirs; index++) mkdirSync(join(home, "wt", `w${index}`));
  }
  return home;
}

test("raport liczy udział complete, godziny, koszt, medianę, powody, checki i wt; bez progów", () => {
  const repo = gitRepo(mkdtempSyncIntoRoots(), "projekt");
  const home = fixture([
    row(repo, "a", 1, { stages: { queen: 1000 }, tokens: { input: 1, output: 2, costUsd: 1 } }),
    row(repo, "b", 2, { stages: { queen: 2000 }, tokens: { input: 1, output: 2, costUsd: 3 } }),
    row(repo, "c", 3, { stages: { queen: 3000 } }),
    row(repo, "d", 4, { result: "blocked", stages: { queen: 4000 }, tokens: { input: 1, output: 2, costUsd: 2 }, reason: "test fail" }),
    row(repo, "p1", 8, { stages: { queen: 500 }, tokens: { input: 1, output: 2, costUsd: 1 } }),
    row(repo, "p2", 9, { result: "blocked", stages: { queen: 500 }, tokens: { input: 1, output: 2, costUsd: 3 }, reason: "test fail" }),
  ], [{ repo, id: "a", rows: [{ name: "lint", durationMs: 100 }, { name: "lint", durationMs: 200 }, { name: "types", durationMs: 5000 }, { name: "build" }, { name: "deploy", durationMs: 60_000 }] }], 2);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toBe("Progi: brak");
  expect(text.split("\n").length).toBeLessThanOrEqual(30);
  expect(text).toContain("| joby | 4 | 2 |");
  expect(text).toContain("| udział complete | 75% | 50% |");
  expect(text).toContain("| godziny bez complete | 40% | 50% |");
  expect(text).toContain("| koszt bez complete | 33% | 75% |");
  expect(text).toContain("| mediana czasu joba | 42 min | 8 min |");
  expect(text).toContain("Powody bez complete, teraz: test fail 1");
  expect(text).toContain("deploy 60 s (1 wierszy)");
  expect(text).toContain("types 5 s (1 wierszy)");
  expect(text).toContain("lint 0 s (2 wierszy)");
  expect(text).toContain("bez durationMs (pominięte): 1");
  expect(text).toContain("Katalogi w wt: 2");
  expect(exceeded).toBe(false);
});

test("ostatni wiersz na (repo, id) wygrywa i liczy się raz", () => {
  const home = fixture([
    row("/missing/repo", "x", 0.5, { result: "blocked", stages: { queen: 100_000 }, reason: "stary" }),
    row("/missing/repo", "x", 0.1),
  ]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text).toContain("| joby | 1 | 0 |");
  expect(text).toContain("| udział complete | 100% | — |");
  expect(text).toContain("| godziny bez complete | — | — |");
  expect(text).not.toContain("stary");
  expect(exceeded).toBe(false);
});

test("konsultacja bez wykonania pod tym id nie jest jobem bez complete; przerwana jest", () => {
  const home = fixture([
    row("/missing/repo", "a", 1, { stages: { queen: 1000 } }),
    row("/missing/repo", "b", 2, { result: "blocked", stages: { queen: 1000 } }),
    row("/missing/repo", "k1", 3, { result: "awaiting-go", stages: { recon: 600, synthesis: 600 } }),
    row("/missing/repo", "k2", 4, { result: "needs-decision", stages: { recon: 600 } }),
    row("/missing/repo", "k3", 5, { result: "blocked", stages: { recon: 1000 } }),
  ]);
  const { text } = buildReport(readLedger(home), NOW, 7);
  expect(text).toContain("| joby | 3 | 0 |");
  expect(text).toContain("| udział complete | 33% | — |");
  expect(text).toContain("| godziny bez complete | 67% | — |");
  expect(text).toContain("| konsultacje bez wykonania pod tym ID (nie wliczone) | 2 (30 min) | 0 (0 min) |");
});

test("repo bez stanu na dysku jest pomijane w checkach, a raport podaje ich liczbę", () => {
  const home = fixture([row("/gone/repo", "y", 1)]);
  const { text } = buildReport(readLedger(home), NOW, 7);
  expect(text).toContain("Repo bez stanu na dysku (checki pominięte): 1");
});

test("checki bez durationMs nie liczą się jako zero, a mediana liczy tylko wiersze z polem", () => {
  const repo = gitRepo(mkdtempSyncIntoRoots(), "projekt");
  const home = fixture(
    [row(repo, "a", 1)],
    [
      { repo, id: "a", rows: [{ name: "lint", durationMs: 1000 }, { name: "lint" }, { name: "no-name" }] },
    ],
  );
  appendChecks(repo, "a", [{ name: "lint", durationMs: 3000 }]);
  const { text } = buildReport(readLedger(home), NOW, 7);
  expect(text).toContain("lint 2 s (2 wierszy)");
  expect(text).toContain("bez durationMs (pominięte): 2");
  expect(text).not.toContain("lint 0 s");
});

test("próg (a): udział complete spadł o co najmniej 10 pp", () => {
  const home = fixture([row("r", "a", 1, { result: "blocked" }), row("r", "b", 1), row("r", "c", 9), row("r", "d", 9)]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toContain("udział complete spadł o 50 pp (100% → 50%)");
  expect(exceeded).toBe(true);
});

test("próg (b): udział godzin bez complete wzrósł o co najmniej 10 pp", () => {
  const home = fixture([
    row("r", "a", 1), row("r", "b", 1, { result: "blocked", stages: { queen: 1000 } }),
    row("r", "c", 9, { stages: { queen: 1000 } }), row("r", "d", 9, { result: "blocked" }),
  ]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toContain("udział godzin bez complete wzrósł o 100 pp (0% → 100%)");
  expect(exceeded).toBe(true);
});

test("próg (c): powód co najmniej 2 razy w okresie i 0 w poprzednim", () => {
  const home = fixture([
    row("r", "a", 1, { result: "blocked", reason: "flaky check" }),
    row("r", "b", 1, { result: "blocked", reason: "flaky check" }),
    row("r", "c", 9), row("r", "d", 9, { result: "blocked", reason: "cos innego" }),
  ]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toContain("nowy powód „flaky check” ×2");
  expect(exceeded).toBe(true);
});

test("powód występujący już w poprzednim okresie nie alarmuje, nawet gdy teraz częściej", () => {
  const home = fixture([
    row("r", "a", 1, { result: "blocked", reason: "flaky check" }),
    row("r", "b", 1, { result: "blocked", reason: "flaky check" }),
    row("r", "e", 1), row("r", "f", 1),
    row("r", "c", 9, { result: "blocked", reason: "flaky check" }),
    row("r", "d", 9),
  ]);
  const { exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(exceeded).toBe(false);
});

test("próg (d): ponad 500 katalogów w wt", () => {
  const home = fixture([], [], 501);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toContain("katalogów w wt 501 (próg 500)");
  expect(exceeded).toBe(true);
});

test("pusty poprzedni okres nie alarmuje mimo spadku complete", () => {
  const home = fixture([row("r", "a", 1, { result: "blocked" })]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toBe("Progi: brak");
  expect(exceeded).toBe(false);
});

test("pusty bieżący okres nie alarmuje", () => {
  const home = fixture([row("r", "a", 9, { result: "blocked" })]);
  const { text, exceeded } = buildReport(readLedger(home), NOW, 7);
  expect(text.split("\n")[0]).toBe("Progi: brak");
  expect(exceeded).toBe(false);
});

test("--zapisz zapisuje raport i nadpisuje go, bez zmiany stdout i kodu wyjścia; bez --zapisz nic nie zapisuje", () => {
  const home = fixture([row("/missing/repo", "a", 1)]);
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line) => { printed.push(String(line)); });
  let exit: number;
  setSystemTime(NOW); // ledgerMain reads the system clock; the file name is its UTC date
  try {
    exit = ledgerMain(["ksiega", "--raport"]);
    expect(existsSync(join(home, "raporty"))).toBe(false);
    const first = printed.join("\n");
    printed.length = 0;
    expect(ledgerMain(["ksiega", "--raport", "--zapisz"])).toBe(exit);
    const file = join(home, "raporty", "2026-11-25.md");
    const saved = readFileSync(file, "utf8");
    expect(saved).toBe(first);
    printed.length = 0;
    expect(ledgerMain(["ksiega", "--raport", "--zapisz"])).toBe(exit);
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(printed.join("\n")).toBe(first);
    expect(readdirSync(join(home, "raporty"))).toEqual(["2026-11-25.md"]);
    expect(readdirSync(home).sort()).toEqual(["ksiega.jsonl", "raporty"]);
  } finally {
    setSystemTime();
    spy.mockRestore();
  }
});

test("--dni bez --raport to błąd, a --raport --dni 1 liczy krótszy okres", () => {
  const home = fixture([row("/missing/repo", "a", 1.5)]);
  expect(() => ledgerMain(["ksiega", "--dni", "3"])).toThrow("--dni działa tylko z --raport");
  const { text } = buildReport(readLedger(home), NOW, 1);
  expect(text).toContain("| joby | 0 | 1 |");
});

test("--raport z progiem zwraca kod 2", () => {
  fixture([], [], 501);
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line) => { printed.push(String(line)); });
  try {
    expect(ledgerMain(["ksiega", "--raport", "--dni", "1"])).toBe(2);
  } finally {
    spy.mockRestore();
  }
  expect(printed[0]).toContain("katalogów w wt 501");
});

function mkdtempSyncIntoRoots(): string {
  const root = mkdtempSync(join(tmpdir(), "caissa-raport-repos-"));
  roots.push(root);
  return root;
}

function readLedger(home: string): LedgerEntry[] {
  return JSON.parse("[" + readFileSync(join(home, "ksiega.jsonl"), "utf8").trim().split("\n").join(",") + "]") as LedgerEntry[];
}

function appendChecks(repo: string, id: string, rows: { name: string; durationMs?: number }[]) {
  writeFileSync(join(jobStateRoot(repo), id, "evidence", "checks-1.json"), JSON.stringify(rows));
}
