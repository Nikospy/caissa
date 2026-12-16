// Agent-facing text is checked by code, not by more prose (audit 2026-12-04): every repo-relative link and anchor in it resolves.
// Size ceilings live in limits.test.ts.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const skill = resolve(import.meta.dir, "..");
const repo = resolve(skill, "../..");
const references = join(skill, "references");

const agentDocs = () => [
  "AGENTS.md", "README.md", "vision.md", "skills/caissa-king/SKILL.md",
  ...["workflow", "zespol", "caissa-state"].map((name) => `context/foundation/${name}.md`),
  ...readdirSync(references).filter((name) => name.endsWith(".md")).map((name) => `skills/caissa-king/references/${name}`),
].filter((path) => existsSync(join(repo, path)));

// GitHub heading slugs: lowercase, punctuation dropped (letters of any script kept), spaces to hyphens, repeats numbered.
export function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>(), out = new Set<string>();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced && /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const base = heading[1].replace(/`/g, "").trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    out.add(count ? `${base}-${count}` : base);
  }
  return out;
}

export function brokenLinks(file: string): string[] {
  const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
  const broken: string[] = [];
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|mailto:|\/)/.test(target)) continue;
    const [path, anchor] = target.split("#");
    const resolved = path ? resolve(dirname(file), decodeURI(path)) : file;
    if (!existsSync(resolved)) { broken.push(`${target} (no file)`); continue; }
    if (anchor && resolved.endsWith(".md") && !anchors(readFileSync(resolved, "utf8")).has(decodeURIComponent(anchor).toLowerCase())) broken.push(`${target} (no anchor)`);
  }
  return broken;
}

test("anchors follow GitHub slugs, Polish letters included", () => {
  expect([...anchors("# Lądowanie\n## Modele i klienci\n## `caissa next`\n## Modele i klienci\n```\n# not a heading\n```")])
    .toEqual(["lądowanie", "modele-i-klienci", "caissa-next", "modele-i-klienci-1"]);
});

test("every repo-relative link and anchor in agent-facing docs resolves", () => {
  const broken = agentDocs().flatMap((path) => brokenLinks(join(repo, path)).map((link) => `${path}: ${link}`));
  expect(broken).toEqual([]);
});

// zespol.md: a code citation names a symbol; line numbers in long-lived docs drift (zespol.md cited runtime.ts:490 when the code sat at :590).
test("long-lived agent docs cite repo code by symbol, not by line number", () => {
  const files = new Set(readdirSync(join(skill, "scripts")).concat(agentDocs().map((path) => path.split("/").pop()!)));
  const cited = agentDocs().flatMap((path) => [...readFileSync(join(repo, path), "utf8").matchAll(/([\w.-]+\.(?:ts|md)):\d+/g)]
    .filter(([, file]) => files.has(file)).map(([match]) => `${path}: ${match}`));
  expect(cited).toEqual([]);
});
