import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const words = (path: string) => readFileSync(path, "utf8").split(/\s+/).filter(Boolean).length;
const roles = ["arbiter", "feasibility", "pawn", "pre-go-king", "proposal", "queen", "sage", "worker"];

test("role prompts stay within 220 words and SKILL.md within 480", () => {
  const references = join(import.meta.dir, "../references");
  expect(readdirSync(references).filter((name) => roles.includes(name.replace(/\.md$/, ""))).length).toBe(roles.length);
  for (const role of roles) expect(words(join(references, `${role}.md`)), role).toBeLessThanOrEqual(220);
  expect(words(join(import.meta.dir, "../SKILL.md"))).toBeLessThanOrEqual(480);
});

// Audit 2026-12-04: execution.md had grown to 96 KB, two thirds of it restating the controller. Raising a ceiling is the player's decision.
test("always-loaded instructions stay within their word budgets", () => {
  const ceilings = { "../../../AGENTS.md": 400, "../references/execution.md": 900, "../references/consideration.md": 1050 };
  for (const [path, limit] of Object.entries(ceilings)) expect(words(join(import.meta.dir, path)), path).toBeLessThanOrEqual(limit);
});

test("injected role prompts carry no Markdown links (the model cannot open them; the target is not a stage input)", () => {
  for (const role of roles) expect(readFileSync(join(import.meta.dir, "../references", `${role}.md`), "utf8"), role).not.toMatch(/\]\([^)]*\)/);
});
