import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { outlineDeferredFile, projectDirectionBlock } from "./direction.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-direction-")));
  roots.push(root);
  const write = (relPath: string, content: string | Buffer) => {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  return { root, write };
}

describe("outlineDeferredFile", () => {
  test("reports binary files for NUL bytes and invalid UTF-8", () => {
    const withNul = Buffer.from([0x41, 0x42, 0x00, 0x43]);
    expect(outlineDeferredFile("assets/logo.png", withNul)).toBe("- assets/logo.png: 4 bytes (binarny)");

    const badUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0xaf, 0xc3]);
    expect(outlineDeferredFile("data/raw.bin", badUtf8)).toBe("- data/raw.bin: 5 bytes (binarny)");
  });

  test("outlines Markdown headings with exact 1-based line numbers", () => {
    const md = [
      "# Specyfikacja",
      "",
      "Wstęp",
      "## Kontrakt API",
      "```sh",
      "# nie-naglowek",
      "```",
      "### Błędy",
    ].join("\n");
    const buf = Buffer.from(md, "utf8");
    const out = outlineDeferredFile("docs/spec.md", buf);

    expect(out).toStartWith(`- docs/spec.md: ${buf.length} bytes\n`);
    expect(out).toContain("L1 # Specyfikacja");
    expect(out).toContain("L4 ## Kontrakt API");
    expect(out).toContain("L8 ### Błędy");
    expect(out).not.toContain("nie-naglowek");
  });

  test("outlines top-level TypeScript exports when no Markdown headings exist", () => {
    const ts = [
      'import { join } from "node:path";',
      "",
      "export type Config = { root: string };",
      "export interface Runner { run(): Promise<void> }",
      "export const defaultTimeout = 5000;",
      "function helper() { return 1; }",
      "export async function startJob(cfg: Config) {",
      "  return join(cfg.root, 'x');",
      "}",
      "export class Scheduler {}",
    ].join("\n");
    const buf = Buffer.from(ts, "utf8");
    const out = outlineDeferredFile("src/runner.ts", buf);

    expect(out).toStartWith(`- src/runner.ts: ${buf.length} bytes\n`);
    expect(out).toContain("L3 export type Config");
    expect(out).toContain("L4 export interface Runner");
    expect(out).toContain("L5 export const defaultTimeout");
    expect(out).toContain("L7 export async function startJob");
    expect(out).toContain("L10 export class Scheduler");
    expect(out).not.toContain("helper()");
  });

  test("falls back to first 2 non-empty lines and strictly respects budget", () => {
    const plain = "\n\nPierwsza linia danych\n\nDruga linia danych\nTrzecia linia danych\n";
    const buf = Buffer.from(plain, "utf8");
    const out = outlineDeferredFile("notes.txt", buf);
    expect(out).toContain("L3 Pierwsza linia danych");
    expect(out).toContain("L5 Druga linia danych");
    expect(out).not.toContain("Trzecia linia danych");

    const hugeMd = Array.from({ length: 80 }, (_, i) => `## Rozdział numer ${i + 1}\ntreść`).join("\n");
    const capped = outlineDeferredFile("docs/huge.md", Buffer.from(hugeMd, "utf8"), 220);
    expect(capped.length).toBeLessThanOrEqual(220);
    expect(capped).toContain("więcej)");
  });
});

describe("projectDirectionBlock", () => {
  test("returns empty string when repo has no direction files, only blank/binary files, or does not exist", () => {
    const r = makeRepo();
    expect(projectDirectionBlock(r.root)).toBe("");
    expect(projectDirectionBlock(join(r.root, "does-not-exist"))).toBe("");

    r.write("vision.md", "   \n\t\n");
    r.write("context/foundation/roadmap.md", Buffer.from([0x00, 0x01, 0x02]));
    r.write("context/foundation/caissa-state.md", Buffer.from([0xff, 0xfe]));
    expect(projectDirectionBlock(r.root)).toBe("");
  });

  test("reads regular files, skips symlinks (file and parent dir), prioritizes active roadmap milestone, and respects maxChars", () => {
    const r = makeRepo();
    r.write("secret.txt", "TOP SECRET");
    r.write("vision.md", "# Wizja\n\n## Cel\nMinimum minut gracza.\n");
    r.write("context/foundation/roadmap.md", [
      "# Roadmapa",
      "",
      "## M-1: Fundament (done)",
      "- [x] Baza",
      "",
      "## M-2: Kierunek projektu (w toku)",
      "- [x] Szkic",
      "- [ ] Moduł direction.ts",
      "",
      "## M-3: Kolejny etap",
      "- [ ] Optymalizacje",
    ].join("\n"));
    r.write("context/foundation/caissa-state.md", [
      "# Stan",
      "",
      "## Historia",
      ...Array.from({ length: 40 }, (_, i) => `- wpis ${i + 1}: archiwalny opis działania systemu`),
      "",
      "## Decyzje",
      "- Decyzja najnowsza: direction.ts bez zależności zewnętrznych",
      "",
      "## Następny ruch",
      "1. Podpiąć wyciąg do promptów",
    ].join("\n"));

    const out = projectDirectionBlock(r.root);
    expect(out).toStartWith("\n\n## Kierunek projektu (wyciąg kontrolera)\n\n");
    expect(out.length).toBeLessThanOrEqual(2200);
    expect(out).toContain("### vision.md\n# Wizja");
    expect(out).toContain("### context/foundation/roadmap.md\n## M-2: Kierunek projektu (w toku)");
    expect(out).not.toContain("## M-1: Fundament (done)");
    expect(out).not.toContain("## M-3: Kolejny etap");
    expect(out).toContain("### context/foundation/caissa-state.md\n## Następny ruch");
    expect(out).toContain("Decyzja najnowsza: direction.ts");
    expect(out).toContain("## Następny ruch");

    // Verify custom smaller maxChars is strictly respected.
    for (const cap of [1200, 500, 150, 30]) {
      const small = projectDirectionBlock(r.root, cap);
      expect(small.length).toBeLessThanOrEqual(cap);
    }

    // Symlinked vision.md must be ignored.
    const linked = makeRepo();
    linked.write("outside.md", "# Tajne");
    symlinkSync(join(linked.root, "outside.md"), join(linked.root, "vision.md"));
    expect(projectDirectionBlock(linked.root)).toBe("");

    // Symlinked context/foundation directory must be ignored.
    const dirLinked = makeRepo();
    dirLinked.write("external/roadmap.md", "# Zewnętrzna roadmapa\n");
    mkdirSync(join(dirLinked.root, "context"), { recursive: true });
    symlinkSync(join(dirLinked.root, "external"), join(dirLinked.root, "context/foundation"));
    expect(projectDirectionBlock(dirLinked.root)).toBe("");
  });

  test("roadmap falls back to first unchecked [ ] section and then whole file when no status keyword is present", () => {
    const r1 = makeRepo();
    r1.write("context/foundation/roadmap.md", [
      "# Roadmap",
      "## M-1: Done",
      "- [x] First",
      "## M-2: Next Up",
      "- [ ] Build feature",
      "## M-3: Later",
      "- [ ] Future work",
    ].join("\n"));
    const out1 = projectDirectionBlock(r1.root);
    expect(out1).toContain("## M-2: Next Up");
    expect(out1).not.toContain("## M-1: Done");
    expect(out1).not.toContain("## M-3: Later");

    const r2 = makeRepo();
    r2.write("context/foundation/roadmap.md", [
      "# Roadmap",
      "## Overview",
      "Everything is shipped.",
      "## Notes",
      "Archive ready.",
    ].join("\n"));
    const out2 = projectDirectionBlock(r2.root);
    expect(out2).toContain("# Roadmap");
    expect(out2).toContain("## Overview");
    expect(out2).toContain("## Notes");
  });
});

describe("projectDirectionBlock on the shape of real 10x roadmap and caissa-state", () => {
  test("open milestone with unfinished slices only, newest decisions, next move without subsections, whole lines", () => {
    const r = makeRepo();
    r.write("context/foundation/roadmap.md", [
      "# Roadmap: X",
      "## Milestone",
      "**M-2: Druga** — Status: open",
      "- **Intent:** Joby rzadziej stają.",
      "- **Scope anchors:** długa lista",
      "  - MS-01: kotwica",
      "## Slices",
      "### S-01: Zrobione wcześniej",
      "- **Status:** done — na main",
      "### S-02: Bieżąca praca",
      "- **Status:** open",
      "## Done",
      "### M-1: Stary",
    ].join("\n"));
    const path = "/Users/someone/dev/very/long/path/to/a/file/that/must/not/be/cut/in/the/middle.ts";
    r.write("context/foundation/caissa-state.md", [
      "# Stan",
      "## Decyzje i uzasadnienia",
      "| Decyzja | Data | Gdzie |",
      "|---|---|---|",
      "| Stara decyzja | 10-14 | a |",
      "| Najnowsza decyzja | 12-05 | b |",
      `| Środkowa decyzja ${"słowo ".repeat(60)}${path} | 2026-11-28 | c |`,
      "## Następny ruch",
      "1. Zrobić ruch.",
      "### Odłożone (i dlaczego)",
      "- Benchmark",
    ].join("\n"));
    const out = projectDirectionBlock(r.root);
    expect(out.length).toBeLessThanOrEqual(2200);
    expect(out).toContain("**M-2: Druga** — Status: open");
    expect(out).toContain("- S-02: Bieżąca praca");
    expect(out).not.toContain("S-01");
    expect(out).not.toContain("MS-01");
    expect(out).toContain("## Następny ruch\n\n1. Zrobić ruch.".replace("\n\n", "\n"));
    expect(out).not.toContain("Odłożone");
    const decisions = out.slice(out.indexOf("Najnowsze decyzje:"));
    expect(decisions.indexOf("Najnowsza decyzja")).toBeLessThan(decisions.indexOf("Środkowa decyzja"));
    expect(decisions.indexOf("Środkowa decyzja")).toBeLessThan(decisions.indexOf("Stara decyzja"));
    for (const word of out.split(/\s+/)) {
      const bare = word.replace(/…$/, "");
      if (bare.startsWith("/Users/someone")) expect(bare).toBe(path);
    }
  });

  test("skips files already in brief inputs, oversized files and files under a symlinked parent", () => {
    const r = makeRepo();
    r.write("vision.md", "# Wizja\nCel.\n");
    r.write("context/foundation/roadmap.md", "## Aktywne (w toku)\n- [ ] coś\n");
    expect(projectDirectionBlock(r.root, 2200, ["vision.md"])).not.toContain("vision.md");
    expect(projectDirectionBlock(r.root, 2200, ["vision.md"])).toContain("### context/foundation/roadmap.md");
    r.write("vision.md", `# Wizja\n${"x".repeat(600 * 1024)}\n`);
    expect(projectDirectionBlock(r.root)).not.toContain("### vision.md");

    const linked = makeRepo();
    linked.write("real/foundation/roadmap.md", "## W toku\n- [ ] a\n");
    symlinkSync(join(linked.root, "real"), join(linked.root, "context"));
    expect(projectDirectionBlock(linked.root)).toBe("");
  });
});
