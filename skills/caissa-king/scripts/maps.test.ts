import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commitStats, lastMapsCommit, mapGraph, mapsAllowed, mapsHits, mapsScope, mapStats, writeTerrain } from "./maps.ts";
import { assertMapsCommits, cherryPickMaps } from "./workspace.ts";
import { revertCommand } from "./delivery.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-maps-")));
  roots.push(root);
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", root, "-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, GIT_AUTHOR_DATE: process.env.STUB_DATE, GIT_COMMITTER_DATE: process.env.STUB_DATE } });
    if (run.exitCode) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const commit = (subject: string) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", subject); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  return { root, git, write, commit };
}

test("mapsAllowed takes the exact map files; skill archives only as additions under the skill's own stamp on a full rebuild", () => {
  const incremental = mapsAllowed("incremental"), full = mapsAllowed("full");
  for (const path of ["AGENTS.md", "context/map/repo-map.md", "context/map/capabilities.tsv", "context/map/evidence/1-history.md", "context/domain/glossary.md", "context/domain/evidence/a.md"]) expect(incremental(path, "M")).toBe(true);
  for (const path of ["src/a.ts", "docs/AGENTS.md", "context/map/.gitattributes", "context/domain/event-storming/board.json", "context/archive/2026-10-25-repo-map/repo-map.md"]) expect(incremental(path, "A")).toBe(false);
  for (const path of ["context/archive/2026-10-25-repo-map/repo-map.md", "context/archive/2026-10-25-2-repo-map/evidence/x.md", "context/archive/2026-10-25-1430-domain-distillation/glossary.md"]) expect(full(path, "A")).toBe(true);
  expect(full("context/archive/2026-10-25-repo-map/repo-map.md", "M")).toBe(false);
  expect(full("context/archive/2026-10-25-fix-repo-map/plan.md", "A")).toBe(false);
  expect(full("context/archive/2026-10-25-demo/plan.md", "A")).toBe(false);
});

test("assertMapsCommits checks every commit's tree: symlink, gitlink behind diff.ignoreSubmodules, 100755, intermediate commit, candidate delta, merge", () => {
  const r = repo();
  r.write("src/app.ts", "app"); r.write("context/map/repo-map.md", "map"); r.write("AGENTS.md", "agents");
  const head = r.commit("base");
  r.write("src/app.ts", "app v2"); r.write("context/map/evidence/1-history.md", "evaluated");
  const candidate = r.commit("job");
  const allowed = mapsAllowed("incremental");
  const attempt = (build: () => void) => { r.git("checkout", "-q", "--detach", "-f", candidate); r.git("clean", "-qfd"); build(); return () => assertMapsCommits(r.root, head, candidate, r.git("rev-parse", "HEAD"), allowed); };
  expect(attempt(() => { r.write("context/map/repo-map.md", "map v2"); r.commit("maps: ok"); })).not.toThrow();
  expect(attempt(() => { symlinkSync("../../src/app.ts", join(r.root, "context/map/repo-map.link")); r.commit("maps: link"); })).toThrow(/tryb 120000/);
  expect(attempt(() => {
    r.git("update-index", "--add", "--cacheinfo", `160000,${head},context/map/evidence/vendor`); r.git("commit", "-q", "-m", "maps: gitlink");
    r.git("config", "diff.ignoreSubmodules", "all");
  })).toThrow(/tryb 160000/);
  r.git("config", "--unset", "diff.ignoreSubmodules");
  expect(attempt(() => { chmodSync(join(r.root, "AGENTS.md"), 0o755); r.git("update-index", "--chmod=+x", "AGENTS.md"); r.git("commit", "-q", "-m", "maps: exec"); })).toThrow(/AGENTS\.md ma tryb 100755/);
  chmodSync(join(r.root, "AGENTS.md"), 0o644);
  expect(attempt(() => { r.write("README.md", "pwned"); r.commit("maps: smuggle"); rmSync(join(r.root, "README.md")); r.write("context/map/repo-map.md", "map v3"); r.commit("maps: restore"); })).toThrow(/wychodzi poza allowlistę: README\.md/);
  expect(attempt(() => { r.write("context/map/evidence/1-history.md", "rewritten"); r.commit("maps: over the arbiter"); })).toThrow(/context\/map\/evidence\/1-history\.md należy do delty kandydata/);
  expect(attempt(() => { r.write("docs/AGENTS.md", "nested"); r.commit("maps: nested"); })).toThrow(/allowlistę: docs\/AGENTS\.md/);
  expect(attempt(() => {
    r.write("context/map/repo-map.md", "side"); const side = r.commit("maps: side");
    r.git("checkout", "-q", "--detach", candidate); r.write("context/domain/glossary.md", "g"); r.commit("maps: other");
    r.git("merge", "-q", "--no-ff", "-m", "merge", side);
  })).toThrow(/ma 2 rodziców/);
});

test("revertCommand undoes the whole range: the map commits, then the job delta", () => {
  const r = repo();
  r.write("src/app.ts", "app"); r.write("context/map/repo-map.md", "map");
  const head = r.commit("base");
  r.write("src/app.ts", "app v2"); const candidate = r.commit("job");
  r.write("context/map/repo-map.md", "map v2"); const maps = r.commit("maps: update");
  const command = revertCommand({ project: r.root, appliedCommit: maps, expectedHead: head, candidateSha: candidate, maps: { candidate, mode: "incremental", sha: maps } });
  expect(command).toStartWith(`git -C ${JSON.stringify(r.root)} revert --no-edit ${candidate}..${maps} && `);
  const run = Bun.spawnSync(["sh", "-c", command], { env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", GIT_EDITOR: "true" } });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  expect(r.git("diff", head, "HEAD")).toBe("");
  expect(revertCommand({ project: r.root, appliedCommit: candidate, expectedHead: head, candidateSha: candidate })).toBe(`git -C ${JSON.stringify(r.root)} revert ${candidate}`);
});

test("mapsHits runs the pawn only for paths the maps name or no capability covers; mapsScope falls back to full", () => {
  const r = repo();
  r.write("context/map/capabilities.tsv", "src\tcore\nsrc/billing\tbilling\n");
  r.write("context/map/repo-map.md", "Pierwszy dzień: src/billing/ i src/main.ts\n");
  r.write("src/main.ts", "m"); r.write("src/other.ts", "o"); r.write("src/billing/pay.ts", "p");
  const from = r.commit("mapy: pierwsza mapa");
  r.write("src/other.ts", "o2"); const quiet = r.commit("job quiet");
  expect(mapsHits(r.root, from, quiet)).toEqual([]);
  r.write("src/billing/pay.ts", "p2"); r.write("src/main.ts", "m2"); r.write("docs/new.md", "n"); r.write("context/map/repo-map.md", "Pierwszy dzień: src/billing/ i src/main.ts\nedited by job\n");
  const loud = r.commit("job loud");
  expect(mapsHits(r.root, from, loud).sort()).toEqual(["docs/new.md", "src/billing/pay.ts", "src/main.ts"]);
  expect(lastMapsCommit(r.root, loud)).toBe(from);
  expect(mapsScope(r.root, quiet, loud, undefined, false)).toEqual({ mode: "incremental", from });
  expect(mapsScope(r.root, quiet, loud, undefined, true)).toEqual({ mode: "full" });
  expect(mapsScope(r.root, quiet, loud, "full", false)).toEqual({ mode: "full" });
  r.git("rm", "-q", "context/map/capabilities.tsv"); const untracked = r.commit("drop tsv");
  expect(mapsScope(r.root, untracked, untracked, undefined, false)).toEqual({ mode: "full" });
  const bare = repo(); bare.write("context/map/repo-map.md", "m"); bare.write("context/map/capabilities.tsv", "a\tb\n");
  const first = bare.commit("job adds maps");
  expect(mapsScope(bare.root, first, first, undefined, false)).toEqual({ mode: "full" });
  const none = repo(); none.write("a.md", "a"); const plain = none.commit("x");
  expect(mapsScope(none.root, plain, plain, undefined, false)).toBeUndefined();
});

test("mapsScope orders a full rebuild at 10 pawn commits since the last full build; statistics commits do not count and a skill archive restarts the count", () => {
  const r = repo();
  r.write("context/map/capabilities.tsv", "src\tcore\n"); r.write("context/map/repo-map.md", "map\n"); r.write("src/a.ts", "a");
  r.commit("mapy: pierwsza mapa");
  const pawn = (count: number) => { for (let i = 0; i < count; i++) r.commit(`maps: pion ${i}`); };
  const scope = () => { const head = r.git("rev-parse", "HEAD"); return mapsScope(r.root, head, head, undefined, false)?.mode; };
  pawn(9);
  for (let i = 0; i < 5; i++) r.commit("maps: statystyki gita (skrypt Caissy)");
  expect(scope()).toBe("incremental");
  pawn(1);
  expect(scope()).toBe("full");
  r.write("context/archive/2026-11-11-repo-map/repo-map.md", "old"); r.commit("maps: pełna przebudowa");
  expect(scope()).toBe("incremental");
  pawn(10);
  expect(scope()).toBe("full");
  // A foreign archive name does not restart the count; a real one with a file in a subdirectory does.
  r.write("context/archive/2026-11-11-other-repo-map/deep/a", "x"); r.commit("maps: obce archiwum");
  expect(scope()).toBe("full");
  r.write("context/archive/2026-11-12-2-repo-map/deep/a", "x"); r.commit("maps: archiwum w podkatalogu");
  expect(scope()).toBe("incremental");
  // Historic archive, then the map deleted and added again: the count starts from the re-add.
  pawn(10);
  r.git("rm", "-q", "context/map/repo-map.md"); r.commit("usunięcie mapy");
  pawn(3);
  r.write("context/map/repo-map.md", "again"); r.commit("mapa od nowa");
  expect(scope()).toBe("incremental");
  pawn(10);
  expect(scope()).toBe("full");
});

test("cherryPickMaps moves the map commits onto a caught-up candidate", () => {
  const r = repo();
  r.write("context/map/repo-map.md", "map\n"); r.write("src/a.ts", "a"); const base = r.commit("base");
  r.write("src/a.ts", "a2"); const candidate = r.commit("job");
  r.write("context/map/repo-map.md", "map\nupdated\n"); const maps = r.commit("maps: update");
  r.git("checkout", "-q", "--detach", candidate); r.write("src/b.ts", "b"); const caught = r.commit("catch-up");
  expect(cherryPickMaps(r.root, candidate, maps)).toBe(true);
  expect(r.git("show", "HEAD:context/map/repo-map.md")).toBe("map\nupdated");
  expect(r.git("rev-parse", "HEAD^")).toBe(caught);
  r.git("checkout", "-q", "--detach", base); r.write("context/map/repo-map.md", "conflict\n"); r.commit("other");
  expect(cherryPickMaps(r.root, candidate, maps)).toBe(false);
  expect(r.git("status", "--porcelain")).toBe("");
});

test("mapStats counts per capability with globs before the longest prefix, Polish and English fix words, without map commits; a short history gets daily buckets", () => {
  const r = repo();
  r.write("context/map/capabilities.tsv", "# pattern\tid\nsrc\tcore\nsrc/billing\tbilling\nsrc/**/*.test.ts\ttests\n");
  const at = (date: string, path: string, subject: string) => { process.env.STUB_DATE = date; r.write(path, subject); r.commit(subject); };
  try {
    at("2025-11-10T10:00:00Z", "src/billing/pay.ts", "add pay");
    at("2026-09-10T10:00:00Z", "src/billing/pay.ts", "billing: Napraw błąd zaokrąglenia");
    at("2026-09-11T10:00:00Z", "src/billing/pay.test.ts", "test pay");
    at("2026-02-01T10:00:00Z", "src/main.ts", "add fixtures and debug output");
    at("2026-09-12T10:00:00Z", "src/main.ts", "maps: map commit counts nothing");
  } finally { delete process.env.STUB_DATE; }
  const long = mapStats(r.root, Date.parse("2026-10-25T00:00:00Z"))!;
  expect(long.window).toStartWith("2025-11-10..HEAD, kubełek kwartał (4), 4 commitów");
  expect(long.rows).toEqual([
    { id: "core", commits: 1, changes: 1, fixes: 0, reverts: 0, change: "M", fix: "L", trend: "fading" },
    { id: "billing", commits: 2, changes: 2, fixes: 1, reverts: 0, change: "H", fix: "H", trend: "constant" },
    { id: "tests", commits: 1, changes: 1, fixes: 0, reverts: 0, change: "M", fix: "L", trend: "rising" },
  ]);
  const short = repo();
  short.write("context/map/capabilities.tsv", "src\tcore\n");
  try { for (const day of ["20", "21", "24"]) { process.env.STUB_DATE = `2026-10-${day}T10:00:00Z`; short.write(`src/${day}.ts`, day); short.commit(day === "24" ? "fix: race" : `add ${day}`); } }
  finally { delete process.env.STUB_DATE; }
  const recent = mapStats(short.root, Date.parse("2026-10-25T10:00:00Z"))!;
  expect(recent.window).toStartWith("2026-10-20..HEAD, kubełek dzień (5)");
  expect(recent.rows[0]).toMatchObject({ commits: 3, fixes: 1, trend: "fading" });
  r.git("rm", "-q", "context/map/capabilities.tsv");
  expect(mapStats(r.root)).toBeUndefined();
});

test("writeTerrain fills the Terrain columns, keeps prose and the * mark, replaces its own note and drops the old stats block", () => {
  const map = ["# Mapa", "", "## Teren", "", "| Możliwość | Co robi | Zmiana | Poprawki | Trend | Gdzie |", "|---|---|---|---|---|---|",
    "| **billing** | płatności | M (162) | H* (realne fixy) | rising | src/billing |", "| ghost | nic | L | L | fading | x |", "", "Legenda.", "",
    "<!-- caissa:stats -->", "stary blok", "<!-- /caissa:stats -->", "", "## Realne powiązania", ""].join("\n");
  const stats = { window: "2026-10-20..HEAD, kubełek dzień (5)", rows: [{ id: "billing", commits: 3, changes: 4, fixes: 1, reverts: 1, change: "H", fix: "L", trend: "constant" }] };
  const once = writeTerrain(map, stats), twice = writeTerrain(once, stats);
  expect(once).toContain("| **billing** | płatności | H (4) | L* (1/3, reverty 1) | constant | src/billing |");
  expect(once).toContain("| ghost | nic | L | L | fading | x |");
  expect(once).toContain("\n\n_Zmiana, Poprawki i Trend przeliczył skrypt Caissy: 2026-10-20..HEAD, kubełek dzień (5)._\n");
  expect(once).not.toContain("caissa:stats");
  expect(once).toContain("Legenda.");
  expect(twice).toBe(once);
  expect(writeTerrain("# bez tabeli\n", stats)).toBe("# bez tabeli\n");
});

test("mapGraph counts runtime imports between capabilities: tsconfig alias, relative, export from, import(), .js to .ts; no import type, tests or untracked files", () => {
  const r = repo();
  r.write("context/map/capabilities.tsv", "app/core\tcore\napp/ui\tui\n");
  r.write("tsconfig.json", '{\n  // comment\n  "compilerOptions": { "paths": { "@/*": ["./app/*"] } }\n}\n');
  r.write("app/core/db.ts", "export const db = 1;\n"); r.write("app/core/types.ts", "export type T = 1;\n");
  r.write("app/core/index.ts", 'export { db } from "./db";\n');
  r.write("app/core/back.ts", 'export * from "../ui/page";\n');
  r.write("app/ui/page.tsx", 'import { db } from "@/core/db";\nimport type { T } from "@/core/types";\nimport React from "react";\nconst lazy = import("../core");\n');
  r.write("app/ui/widget.astro", '---\nimport { db } from "@/core/db.js";\n---\n<p>{db}</p>\n');
  r.write("app/ui/page.test.ts", 'import { db } from "@/core/db";\n');
  r.commit("code");
  r.write("app/ui/draft.ts", 'import { db } from "@/core/db";\n');
  expect(mapGraph(r.root)).toEqual({ edges: 5, rows: [
    { id: "core", dependents: 1, inbound: 3, outbound: 1 },
    { id: "ui", dependents: 1, inbound: 1, outbound: 3 },
  ] });
  r.git("rm", "-q", "context/map/capabilities.tsv"); rmSync(join(r.root, "context/map/capabilities.tsv"), { force: true });
  expect(mapGraph(r.root)).toBeUndefined();
});

test("writeTerrain fills Zasięg from the graph: empty cell gets numbers, * survives, a capability without TS/JS keeps its prose, the note names Zasięg and edges", () => {
  const map = ["## Teren", "", "| Możliwość | Zmiana | Zasięg |", "|---|---|---|", "| core | M | |", "| ui | L | H* (stara proza, 55 w SQL) |", "| sql | L | proza SQL |", "",
    "_Zmiana, Poprawki i Trend przeliczył skrypt Caissy: stare okno._", ""].join("\n");
  const stats = { window: "okno", rows: ["core", "ui", "sql"].map((id) => ({ id, commits: 1, changes: 1, fixes: 0, reverts: 0, change: "M", fix: "L", trend: "constant" })) };
  const graph = { edges: 5, rows: [{ id: "core", dependents: 1, inbound: 3, outbound: 1 }, { id: "ui", dependents: 1, inbound: 1, outbound: 3 }] };
  const once = writeTerrain(map, stats, graph);
  expect(once).toContain("| core | M (1) | H (wchodzi 3 z 1 możliwości, wychodzi 1) |");
  expect(once).toContain("| ui | M (1) | M* (wchodzi 1 z 1 możliwości, wychodzi 3) |");
  expect(once).toContain("| sql | M (1) | proza SQL |");
  expect(once).toContain("\n_Zmiana, Poprawki, Trend i Zasięg przeliczył skrypt Caissy: okno, graf importów 5 krawędzi._\n");
  expect(once).not.toContain("stare okno");
  expect(writeTerrain(once, stats, graph)).toBe(once);
  expect(writeTerrain(map, stats)).toContain("| ui | M (1) | H* (stara proza, 55 w SQL) |");
});

test("commitStats in a repo without TS/JS writes the same text as before the graph", () => {
  const r = repo();
  const map = ["## Teren", "", "| Możliwość | Zmiana | Zasięg |", "|---|---|---|", "| docs | L | proza |", ""].join("\n");
  r.write("context/map/capabilities.tsv", "docs\tdocs\n"); r.write("docs/a.md", "a"); r.write("context/map/repo-map.md", map);
  r.commit("docs");
  expect(mapGraph(r.root)).toBeUndefined();
  const expected = writeTerrain(map, mapStats(r.root)!);
  commitStats(r.root, "run-1");
  expect(readFileSync(join(r.root, "context/map/repo-map.md"), "utf8")).toBe(expected);
  expect(expected).toContain("| docs | H (1) | proza |\n\n_Zmiana, Poprawki i Trend przeliczył skrypt Caissy: ");
  expect(r.git("log", "-1", "--format=%s")).toBe("maps: statystyki gita (skrypt Caissy)");
});

test("writeTerrain splits rows only on unescaped pipes, so a \\| cell keeps its text and the script columns stay in place", () => {
  const map = ["## Teren", "", "| Możliwość | Co robi | Zmiana | Poprawki | Trend | Zasięg |", "|---|---|---|---|---|---|", "| core | A \\| B | L | L | fading | proza |", ""].join("\n");
  const stats = { window: "okno", rows: [{ id: "core", commits: 2, changes: 3, fixes: 1, reverts: 0, change: "H", fix: "H", trend: "rising" }] };
  const graph = { edges: 1, rows: [{ id: "core", dependents: 1, inbound: 1, outbound: 0 }] };
  expect(writeTerrain(map, stats, graph)).toContain("| core | A \\| B | H (3) | H (1/2) | rising | H (wchodzi 1 z 1 możliwości, wychodzi 0) |\n");
});
