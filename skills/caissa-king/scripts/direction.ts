import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Teza 1: queen, worker and arbiter see where the project is heading. The block is a controller extract cut at whole lines,
// never a model summary; files the role already gets whole (brief inputs) are left out.
const maxFileBytes = 512 * 1024;
const fencePattern = /^\s*(?:`{3,}|~{3,})/;
const headingPattern = /^(#{1,4})\s+\S/;
const exportPattern = /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|type|interface|enum)\b/;
const activePattern = /(?:^|[^\p{L}\p{N}])(in\s+progress|w\s+toku|active|bieżąc\p{L}*)(?=$|[^\p{L}\p{N}])/iu;
const directionPrefix = "\n\n## Kierunek projektu (wyciąg kontrolera)\n\n";
export const directionBudget = 2200;

export function decodeUtf8(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

// A regular UTF-8 text file inside tree: no symlink on any segment, at most maxBytes; anything else is absent, never a throw.
export function readProjectText(tree: string, relPath: string, maxBytes = maxFileBytes): string | undefined {
  try {
    let current = tree;
    const parts = relPath.split("/");
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const info = lstatSync(current);
      if (info.isSymbolicLink()) return undefined;
      if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.size > maxBytes) return undefined;
    }
    return decodeUtf8(readFileSync(current))?.replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
}

// Cuts a line at a word boundary so paths and names stay whole.
export function clipLine(line: string, max: number): string {
  if (line.length <= max) return line;
  if (max <= 1) return "";
  const cut = line.lastIndexOf(" ", max - 1);
  return `${line.slice(0, cut > max / 2 ? cut : max - 1).trimEnd()}…`;
}

// Whole lines while they fit; one line longer than the budget is clipped at a word.
function headLines(lines: string[], budget: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost > budget) {
      const room = budget - used - (kept.length ? 1 : 0);
      if (!kept.length || room >= 60) kept.push(clipLine(line, room));
      else if (used + 2 <= budget) kept.push("…");
      break;
    }
    kept.push(line);
    used += cost;
  }
  return kept.join("\n").trim();
}

type Section = { title: string; lines: string[] };
// Splits on headings of the given level outside code fences; the first entry (title "") is the text before them.
function sections(lines: string[], level: number): Section[] {
  const pattern = new RegExp(`^#{${level}}\\s+(.+)$`);
  const result: Section[] = [{ title: "", lines: [] }];
  let fence = false;
  for (const line of lines) {
    if (fencePattern.test(line)) fence = !fence;
    const match = fence ? null : pattern.exec(line);
    if (match) result.push({ title: match[1]!.trim(), lines: [line] });
    else result.at(-1)!.lines.push(line);
  }
  return result;
}

const until = (lines: string[], stop: RegExp) => {
  const end = lines.findIndex((line, index) => index > 0 && stop.test(line));
  return end < 0 ? lines : lines.slice(0, end);
};

// 10x roadmap: the open milestone plus slices and foundations whose Status is not done. Other roadmaps: the active
// or first unchecked section, else the head of the file.
function roadmapExtract(text: string, budget: number): string {
  const top = sections(text.split("\n"), 2);
  const milestone = top.find((s) => /^Milestone\b/i.test(s.title) && /Status:\**\s*open/i.test(s.lines.join("\n")));
  const open = top.filter((s) => /^(Slices|Foundations)\b/i.test(s.title)).flatMap((s) =>
    sections(s.lines, 3).slice(1).filter((item) => !/Status:\**\s*done/i.test(item.lines.join("\n"))).map((item) => `- ${item.title}`));
  if (milestone || open.length) {
    const head = milestone ? until(milestone.lines, /^- \*\*Scope anchors/i) : [];
    const list = open.length ? ["Otwarte slice'y:", ...open] : ["Otwarte slice'y: brak (wszystkie done)"];
    const headText = headLines(head, Math.floor(budget / 2));
    return [headText, headLines(list, budget - headText.length - 1)].filter(Boolean).join("\n");
  }
  const active = top.slice(1).find((s) => activePattern.test(s.lines.join("\n")))
    ?? top.slice(1).find((s) => /(?:^|[\s|])\[ \](?=$|[\s|])/m.test(s.lines.join("\n")));
  return headLines(active?.lines ?? text.trim().split("\n"), budget);
}

// The first MM-DD (optionally YYYY-MM-DD) in a row's cells; decision tables put the date in different columns.
const dateKey = (cells: string[]) => {
  const match = cells.map((cell) => /^(?:\d{4}-)?(\d{2})-(\d{2})\b/.exec(cell)).find(Boolean);
  return match ? Number(match[1]) * 100 + Number(match[2]) : -1;
};

// caissa-state.md: the current result, active work and next move without their subsections, then the newest decisions.
// Decision dates carry no year ("10-14", "12-05"); month-day order is right within one year of work.
function stateExtract(text: string, budget: number): string {
  const top = sections(text.split("\n"), 2);
  const pinned = [/^(Następny ruch|Next)/i, /^Aktywna praca/i, /^Bieżący rezultat/i]
    .flatMap((title) => top.filter((s) => title.test(s.title)))
    .map((s) => until(s.lines, /^#{3,}\s/).join("\n").trim());
  const pinnedText = headLines(pinned.join("\n\n").split("\n"), Math.floor(budget * 0.55));
  const decisionLines = top.filter((s) => /^(Decyzje|Decisions)/i.test(s.title)).flatMap((s) => s.lines);
  const rows = decisionLines
    .filter((line) => /^\|/.test(line) && !/^\|\s*-/.test(line))
    .slice(1)
    .map((row, index) => ({ cells: row.split("|").slice(1, -1).map((cell) => cell.trim()).filter(Boolean), index }))
    .map((row) => ({ ...row, key: dateKey(row.cells) }))
    .sort((a, b) => b.key - a.key || b.index - a.index)
    // The longest cell is the decision; the date and the "where it applies" link add nothing an agent acts on.
    .map(({ cells }) => `- ${clipLine(cells.reduce((long, cell) => (cell.length > long.length ? cell : long), ""), 220)}`);
  const decisions = headLines(rows.length ? ["Najnowsze decyzje:", ...rows] : decisionLines, budget - pinnedText.length - 2);
  const result = [pinnedText, decisions].filter(Boolean).join("\n\n");
  return result || headLines(text.trim().split("\n"), budget);
}

export function projectDirectionBlock(tree: string, maxChars = directionBudget, excludePaths: readonly string[] = []): string {
  const sources: [string, number, (text: string, budget: number) => string][] = [
    ["vision.md", 0.25, (text, budget) => headLines(text.trim().split("\n"), budget)],
    ["context/foundation/roadmap.md", 0.35, roadmapExtract],
    ["context/foundation/caissa-state.md", 0.4, stateExtract],
  ];
  const present = sources.flatMap(([path, share, extract]) => {
    const text = excludePaths.includes(path) ? undefined : readProjectText(tree, path);
    return text?.trim() ? [{ path, share, extract, text }] : [];
  });
  // Each source gets its share of what is left, so a short vision leaves room for the roadmap and state.
  let available = maxChars - directionPrefix.length;
  let shares = present.reduce((sum, source) => sum + source.share, 0);
  const blocks: string[] = [];
  for (const { path, share, extract, text } of present) {
    const header = `### ${path}\n`;
    const body = extract(text, Math.floor((available * share) / shares) - header.length - 2);
    shares -= share;
    if (!body) continue;
    blocks.push(header + body);
    available -= header.length + body.length + 2;
  }
  const result = blocks.length ? `${directionPrefix}${blocks.join("\n\n")}` : "";
  return result.length <= maxChars ? result : "";
}

function truncateLine(line: string, maxLen: number): string {
  if (line.length <= maxLen) return line;
  return maxLen > 1 ? `${line.slice(0, maxLen - 1)}…` : line.slice(0, maxLen);
}

// Deferred queen input: size plus an outline (headings, else top-level exports, else the first lines) with 1-based line numbers.
export function outlineDeferredFile(path: string, bytes: Buffer, budget = 600): string {
  const text = decodeUtf8(bytes);
  if (text === undefined) return `- ${path}: ${bytes.length} bytes (binarny)`;
  if (budget <= 0) return "";
  const header = `- ${path}: ${bytes.length} bytes`;
  if (header.length >= budget) return header.slice(0, budget);

  const headings: string[] = [];
  const exportsList: string[] = [];
  const firstNonEmpty: string[] = [];
  let inFence = false;
  for (const [i, line] of text.split("\n").entries()) {
    const clean = line.replace(/\r$/, "");
    const trimmed = clean.trim();
    if (trimmed && firstNonEmpty.length < 2) firstNonEmpty.push(`  L${i + 1} ${truncateLine(trimmed, 80)}`);
    if (fencePattern.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (headingPattern.test(clean)) headings.push(`  L${i + 1} ${truncateLine(trimmed, 120)}`);
    else if (exportPattern.test(clean)) exportsList.push(`  L${i + 1} ${truncateLine(trimmed, 120)}`);
  }
  const chosen = headings.length ? headings : exportsList.length ? exportsList : firstNonEmpty;
  const kept: string[] = [];
  let used = header.length;
  for (const [index, entry] of chosen.entries()) {
    const more = (left: number) => `  …(+${left} więcej)`;
    const reserve = index < chosen.length - 1 ? more(chosen.length - index - 1).length + 1 : 0;
    if (used + 1 + entry.length + reserve > budget) {
      if (used + 1 + more(chosen.length - index).length <= budget) kept.push(more(chosen.length - index));
      break;
    }
    kept.push(entry);
    used += 1 + entry.length;
  }
  return [header, ...kept].join("\n");
}
