// Mapa joba: samodzielny <job>/mapa.html z danymi wbudowanymi w plik, przepisywany przy każdym ruchu figury i zmianie fazy.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { playerReport } from "./work.ts";

const MAX = 40_000;
const STOP = ["needs-decision", "awaiting-go", "blocked", "complete", "triage"];
// Faza joba → krok szyny; dispatching/queued i blocked rozstrzyga kontekst.
const SZYNA: Record<string, string> = {
  recon: "recon", sage: "sage", feasibility: "feasibility", synthesis: "synthesis", "needs-decision": "go", "awaiting-go": "go",
  setup: "queen", queen: "queen", worker: "worker", integration: "worker", catchup: "worker", checks: "checks", arbiter: "arbiter", land: "land", complete: "complete", triage: "complete",
};
const OPIS: Record<string, string> = {
  dispatching: "wysyłanie", queued: "w kolejce", recon: "rozpoznanie", sage: "krytyka mędrca", feasibility: "ocena wykonalności", synthesis: "składanie propozycji",
  "needs-decision": "wymaga decyzji gracza", "awaiting-go": "czeka na „go”", setup: "przygotowanie", queen: "plan królowej", worker: "wykonanie", integration: "scalanie",
  catchup: "doganianie celu", checks: "sprawdzenia", arbiter: "ocena arbitra", land: "lądowanie", complete: "zakończone", triage: "do decyzji gracza", blocked: "stoi",
};
// Etykieta wywołania → figura (kolor, nazwa) i tytuł ruchu.
const FIGURA: Record<string, string> = { recon: "krol", synthesis: "krol", sage: "sage", feasibility: "queen", queen: "queen", worker: "worker", arbiter: "arbiter" };
const TYTUL: Record<string, string> = {
  recon: "Rozpoznanie projektu", sage: "Niezależna krytyka", feasibility: "Czy da się to zrobić w tym repo", synthesis: "Propozycja do decyzji",
  queen: "Plan wykonania: podział na zadania", worker: "Wykonanie zadania", arbiter: "Ocena wyniku",
};

export const cut = (value: string) => value.length > MAX ? `${value.slice(0, MAX)}\n\n… [ucięte, całość ${value.length} znaków]` : value;
const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
const json = (path: string): any => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };

type Transcript = { key: string; text?: string; tools?: string };
const transcripts = new Map<string, Transcript>();
// omp --mode json: ostatnia linia agent_end niesie całą rozmowę. Parsowanie raz na wersję pliku.
function transcript(path: string): Omit<Transcript, "key"> {
  let key: string;
  try { const info = statSync(path); key = `${info.size}:${info.mtimeMs}`; } catch { return {}; }
  const known = transcripts.get(path);
  if (known?.key === key) return known;
  const result: Transcript = { key };
  const raw = read(path) ?? "";
  try {
    const event = JSON.parse(raw.slice(raw.trimEnd().lastIndexOf("\n") + 1));
    if (event?.type === "agent_end" && Array.isArray(event.messages)) {
      const tools = new Map<string, number>();
      for (const message of event.messages) {
        if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part?.type === "toolCall" || part?.type === "tool_use") tools.set(part.name, (tools.get(part.name) ?? 0) + 1);
          if (part?.type === "text" && part.text?.trim()) result.text = part.text;
        }
      }
      if (tools.size) result.tools = [...tools].map(([name, count]) => `${name} ×${count}`).join(", ");
    } else if (typeof event?.result === "string") result.text = event.result;
  } catch { if (raw.trim() && !raw.startsWith("{")) result.text = raw.trim(); }
  transcripts.set(path, result);
  return result;
}

const argvThinking = (path: string): string | null => {
  const argv: unknown = json(path)?.argv;
  return Array.isArray(argv) && argv.includes("--thinking") ? String(argv[argv.indexOf("--thinking") + 1]) : null;
};

type Start = { id: string; label: string; at: string; client: string; model: string; thinking?: string; prewalkInto?: string; round?: number };
type End = { at?: string; exit?: number; durationMs?: number; costUsd?: number; problem?: string };

export function mapData(job: string) {
  const discussion = json(join(job, "deliberation.json")), run = json(join(job, "run.json"));
  const request = discussion ? json(join(job, "deliberation", String(discussion.revision), "packet/request.json")) : undefined;
  const calls = new Map<string, { start?: Start; end?: End }>();
  for (const line of (read(join(job, "calls.jsonl")) ?? "").split("\n")) {
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    const call = calls.get(event.id) ?? {};
    if (event.event === "start") call.start = event; else call.end = event;
    calls.set(event.id, call);
  }
  // A resumed stage reuses its stable artifact paths. Show its newest call,
  // not old timing/errors paired with the newly written prompt and output.
  const latest = new Map<string, { start: Start; end?: End }>();
  for (const call of calls.values()) {
    if (call.start) latest.set(`${call.start.round ?? ""}:${call.start.label}`, { start: call.start, end: call.end });
  }
  const started = [...latest.values()].sort((a, b) => a.start.at.localeCompare(b.start.at));
  const lastQueen = started.filter(({ start }) => start.label.startsWith("queen-")).at(-1)?.start.id;
  const ruchy = started.map(({ start, end }) => {
    const base = start.round === undefined ? job : join(job, "deliberation", String(start.round));
    const krok = start.round === undefined ? start.label.split("-")[0]! : start.label;
    // Odpowiedź: packet konsultacji, plan ostatniej królowej, a dla reszty ostatnia wiadomość z transkryptu.
    const answer = start.round !== undefined ? join(base, "packet", krok === "synthesis" ? "proposal.md" : krok === "sage" ? "sage.json" : `${krok}.md`)
      : start.id === lastQueen ? join(job, "allocation/plan.json") : undefined;
    const file = answer && existsSync(answer) ? answer : undefined;
    const stdout = join(base, "evidence", `${start.label}.stdout`);
    const said = end ? transcript(stdout) : {};
    let odpowiedz = file ? read(file) : said.text;
    if (file?.endsWith(".json") && odpowiedz) { try { odpowiedz = JSON.stringify(JSON.parse(odpowiedz), null, 2); } catch { /* surowy tekst */ } }
    const prompt = join(base, "evidence", `${start.label}.prompt.md`), pytanie = read(prompt);
    const zadanie = krok === "worker" ? start.label.split("-").slice(2).join("-") : "";
    return {
      id: start.id, at: start.at, label: start.label, krok, rola: FIGURA[krok] ?? "worker", kontekst: start.round === undefined ? "wykonanie" : "konsultacja",
      tytul: (TYTUL[krok] ?? start.label) + (zadanie ? `: ${zadanie}` : "") + ((start.round ?? 1) > 1 ? ` · runda ${start.round}` : ""),
      // Starsze calls.jsonl nie mają thinking; exit.json etapu zachowuje argv klienta.
      model: start.model, client: start.client, thinking: start.thinking ?? argvThinking(join(base, "evidence", `${start.label}.exit.json`)), prewalkInto: start.prewalkInto ?? null,
      trwa: !end, czasMs: end?.durationMs ?? null, kosztUsd: end?.costUsd ?? null, exit: end?.exit ?? null, problem: end?.problem ?? null,
      pytanie: pytanie === undefined ? null : cut(pytanie), pytaniePlik: pytanie === undefined ? null : prompt,
      odpowiedz: odpowiedz ? cut(odpowiedz) : null, odpowiedzPlik: file ?? (existsSync(stdout) ? stdout : null), przebieg: said.tools ?? null,
    };
  });

  // Figury: zatwierdzone modele obu etapów, stan z ich ruchów.
  const roster: [string, string, any][] = [
    ...Object.entries(request?.models ?? {}).map(([name, model]): [string, string, any] => [name === "king" ? "krol" : name, "konsultacja", model]),
    ...Object.entries(run?.models ?? {}).map(([name, model]): [string, string, any] => [name, "wykonanie", model]),
  ];
  const figury = roster.map(([rola, kontekst, model]) => {
    const own = ruchy.filter((ruch) => ruch.rola === rola && ruch.kontekst === kontekst);
    const live = own.find((ruch) => ruch.trwa), last = own.at(-1);
    const stan = live ? `pracuje: ${live.label}` : last?.exit ? `błąd (kod ${last.exit})` : own.length ? `zrobione · ruchów ${own.length}` : "czeka";
    return { rola, kontekst, model: model?.model ?? "", client: model?.client ?? "", prewalkInto: model?.prewalkInto ?? null, thinking: [...new Set(own.map((ruch) => ruch.thinking).filter(Boolean))].join(" / ") || null, stan, aktywny: Boolean(live) };
  });

  const state = run ?? discussion ?? {};
  const phase: string = state.phase ?? "dispatching";
  const resumed = phase === "blocked" ? (run ? run.resumePhase : ruchy.filter((ruch) => ruch.kontekst === "konsultacja").at(-1)?.krok) : phase;
  const linki: { nazwa: string; href: string }[] = [];
  if (run && !discussion) {
    // Wykonanie z --brief: konsultacja jest tylko w treści „go”; dłuższe ID wygrywa (ipad-wifi-go ⊃ ipad-wifi).
    const root = dirname(job), self = basename(job);
    const source = readdirSync(root).filter((id) => id !== self && existsSync(join(root, id, "deliberation.json")) && new RegExp(`(^|[^a-z0-9-])${id}([^a-z0-9-]|$)`).test(String(run.approval ?? "")))
      .sort((a, b) => b.length - a.length)[0];
    if (source) linki.push({ nazwa: `konsultacja ${source}`, href: `../${source}/mapa.html` });
  }
  if (run?.predecessor) linki.push({ nazwa: `poprzednie wykonanie ${run.predecessor}`, href: `../${run.predecessor}/mapa.html` });
  const evidence = join(job, "evidence");
  let checks: string | undefined, checkedAt = -Infinity, poza: string | undefined, pozaAt = -Infinity;
  for (const name of existsSync(evidence) ? readdirSync(evidence) : []) {
    const checksName = /^checks-.*\.json$/.test(name);
    const pozaName = /^out-of-scope-.*\.json$/.test(name);
    if (!checksName && !pozaName) continue;
    const modified = statSync(join(evidence, name)).mtimeMs;
    if (checksName && modified > checkedAt) { checks = name; checkedAt = modified; }
    if (pozaName && modified > pozaAt) { poza = name; pozaAt = modified; }
  }
  if (checks) linki.push({ nazwa: "najnowsze kontrole", href: `evidence/${checks}` });
  if (poza) linki.push({ nazwa: "zmiany poza outputs", href: `evidence/${poza}` });
  return {
    job: state.id ?? basename(job), katalog: job, projekt: state.project ?? null, faza: SZYNA[resumed ?? ""] ?? (run ? "queen" : "recon"), stan: phase,
    stanOpis: (OPIS[phase] ?? phase) + (run?.redChecks ? ` · bez arbitra, czerwony check: ${run.redChecks.join(", ")}` : run?.verdict ? ` · arbiter: ${run.verdict}` : ""), trwa: !STOP.includes(phase),
    blad: phase === "blocked" ? state.problem ?? json(join(job, "failure.json"))?.message ?? null : null,
    cel: json(join(job, "approved/brief.json"))?.goal ?? null, intencja: request?.intent ?? null,
    aktualizacja: new Date().toISOString(), figury, ruchy, linki,
    outOfScope: Array.isArray(run?.outOfScope) ? run.outOfScope.filter((path: unknown) => typeof path === "string").sort() : [],
    playerReport: run ? playerReport(run.work?.jobs) : null,
  };
}

// Best effort, jak wakeKing: awaria mapy nigdy nie zmienia wyniku joba.
export function writeMap(directory: string) {
  try {
    const job = directory.replace(/\/+$/, "").replace(/\/deliberation\/\d+$/, "");
    const data = mapData(job);
    const html = readFileSync(join(import.meta.dir, "mapa.html"), "utf8")
      .replace("<!--odswiez-->", () => data.trwa ? `<meta http-equiv="refresh" content="5">` : "")
      .replace("/*dane*/", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
    const path = join(job, "mapa.html"), temporary = `${path}.${process.pid}.tmp`;
    try { writeFileSync(temporary, html); renameSync(temporary, path); }
    finally { rmSync(temporary, { force: true }); }
  } catch { /* mapa jest podglądem, nie stanem */ }
}
