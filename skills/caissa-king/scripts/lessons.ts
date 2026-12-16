import { clipLine, readProjectText } from "./direction.ts";
import type { Brief } from "./outcome.ts";

export const lessonsWordBudget = 300;
// A word budget alone lets one huge token (base64, a minified line) into the prompt; characters cap it too.
const charsPerWord = 12;
const maxLessonsBytes = 256 * 1024;

export type SelectedLessons = {
  text: string;
  totalWords: number;
  selectedWords: number;
  truncated: boolean;
  warning?: string;
};

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function tokenize(text: string): string[] {
  return text
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3);
}

function splitEntries(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (/^##\s+/m.test(normalized)) {
    const sections: string[] = [];
    let current: string[] = [];
    let fence = false;
    for (const line of normalized.split("\n")) {
      if (/^\s*(?:`{3,}|~{3,})/.test(line)) fence = !fence;
      if (!fence && /^##\s+/.test(line) && current.length) {
        const block = current.join("\n").trim();
        if (block) sections.push(block);
        current = [line];
      } else {
        current.push(line);
      }
    }
    const last = current.join("\n").trim();
    if (last) sections.push(last);
    return sections;
  }
  const entries: string[] = [];
  for (const paragraph of normalized.split(/\n[ \t]*\n+/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    if (/^-\s+/m.test(trimmed)) {
      let current: string[] = [];
      for (const line of trimmed.split("\n")) {
        if (/^-\s+/.test(line) && current.length) {
          const item = current.join("\n").trim();
          if (item) entries.push(item);
          current = [line];
        } else {
          current.push(line);
        }
      }
      const last = current.join("\n").trim();
      if (last) entries.push(last);
    } else {
      entries.push(trimmed);
    }
  }
  return entries;
}

function trimToWords(text: string, budgetWords: number): string {
  if (budgetWords <= 0) return "";
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= budgetWords) return words.join(" ");
  return `${words.slice(0, budgetWords).join(" ")}…`;
}

export function selectLessons(
  tree: string,
  brief: Pick<Brief, "goal" | "inputs" | "outputs" | "checks">,
  budgetWords = lessonsWordBudget,
): SelectedLessons {
  const raw = readProjectText(tree, "context/foundation/lessons.md", maxLessonsBytes);
  if (raw === undefined) return { text: "", totalWords: 0, selectedWords: 0, truncated: false };

  const totalWords = countWords(raw);
  if (totalWords === 0) return { text: "", totalWords: 0, selectedWords: 0, truncated: false };

  const trimmed = raw.trim();
  const maxChars = budgetWords * charsPerWord;
  if (totalWords <= budgetWords && trimmed.length <= maxChars) {
    return { text: trimmed, totalWords, selectedWords: totalWords, truncated: false };
  }

  const warning = `context/foundation/lessons.md ma ${totalWords} słów (budżet promptu: ${budgetWords}); wybrano najtrafniejsze lekcje zamiast blokować job — rozważ przycięcie (10x-lesson).`;
  const entries = splitEntries(trimmed);
  if (!entries.length || budgetWords <= 0) {
    return { text: "", totalWords, selectedWords: 0, truncated: true, warning };
  }

  const queryTokens = [
    ...new Set([
      ...brief.outputs.flatMap(tokenize),
      ...brief.inputs.flatMap(tokenize),
      ...tokenize(brief.goal),
      ...brief.checks.flatMap((check) => tokenize(check.name)),
    ]),
  ];

  const scored = entries.map((entry, index) => {
    const entryTokens = new Set(tokenize(entry));
    let matches = 0;
    for (const token of queryTokens) {
      if (entryTokens.has(token)) matches += 1;
    }
    const score = matches + index / entries.length;
    return { index, text: entry, words: countWords(entry), chars: entry.length, score };
  });

  const ranked = [...scored].sort((a, b) => b.score - a.score || b.index - a.index);
  const chosen: typeof scored = [];
  let usedWords = 0;
  let usedChars = 0;

  for (const entry of ranked) {
    if (usedWords + entry.words <= budgetWords && usedChars + entry.chars + 2 <= maxChars) {
      chosen.push(entry);
      usedWords += entry.words;
      usedChars += entry.chars + 2;
    }
  }

  if (!chosen.length) {
    const top = ranked[0]!;
    const clipped = clipLine(trimToWords(top.text, budgetWords), maxChars);
    return { text: clipped, totalWords, selectedWords: countWords(clipped), truncated: true, warning };
  }

  chosen.sort((a, b) => a.index - b.index);
  const text = chosen.map((entry) => entry.text).join("\n\n");
  return { text, totalWords, selectedWords: countWords(text), truncated: true, warning };
}
