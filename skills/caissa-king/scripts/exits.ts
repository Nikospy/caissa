import { join } from "node:path";
import { entry } from "./shared.ts";

// A changed brief needs the player's own words; a ready-made approval in a wake reads as consent (T100, cień 2026-10-21 pkt 4). deliver refuses it unchanged.
export const askPlayer = "<zapytaj gracza i wpisz jego słowa zgody>";
type Context = { project: string; id: string; directory: string; briefSource?: string; digest?: string };
const cli = (c: Context, command: string) => `${entry()} ${command} ${JSON.stringify(c.project)} --id ${c.id}`;
const revised = (c: Context) => `${cli(c, "deliver").replace(`--id ${c.id}`, `--id ${c.id.slice(0, 55)}-revised`)} --from ${c.id} --brief ${JSON.stringify(c.briefSource ?? join(c.directory, "decision-brief.json"))} --models ${JSON.stringify(join(c.directory, "approved/models.json"))} --go ${JSON.stringify(askPlayer)}`;
const gitStatus = (c: Context) => `git -C ${JSON.stringify(c.project)} status --short`;
const resume = (c: Context) => cli(c, "resume");
const previewFix = (c: Context) => `${resume(c)} --preview ${JSON.stringify(join(c.directory, "preview-fix.json"))}`;
const status = (c: Context) => cli(c, "status");
const refresh = (c: Context) => `${cli(c, "clarify")} --refresh`;

// Every persisted reason has exactly one operator action. Unclassified exceptions use failure.
export const exitMap = {
  failure: { instruction: "Kontroler zatrzymał się z błędem; usuń wskazaną przyczynę i wznów ten sam job.", command: resume },
  stopped: { instruction: "Job został zatrzymany przez gracza; praca pozostaje na gałęziach i w worktree.", command: status },
  superseded: { instruction: "Job został zastąpiony przez nowszy; sprawdź skrzynkę projektu.", command: (c: Context) => `${entry()} status ${JSON.stringify(c.project)}` },
  "queen-refused": { instruction: "Królowa odmówiła wykonania; zmień brief i zatwierdź nowy job.", command: revised },
  // S-10 shift-handover-and-swaps (client-app, 2026-10-23): the worker stopped while its checks ran in the background and asked nothing; "wymaga decyzji gracza" was false.
  "worker-blocked": { instruction: "Worker się zatrzymał, powód w handoffie: przy pytaniu do gracza zmień brief, przy przerwanej pracy bez pytania zatwierdź ten sam brief; w obu przypadkach nowy job przez --from.", command: revised },
  decision: { instruction: "Job wymaga decyzji gracza; zmień brief i zatwierdź nowy job.", command: revised },
  "brief-defect": { instruction: "Arbiter wskazał kryteria niezaliczalne z winy briefu (opis niżej); popraw brief i zatwierdź nowy job.", command: revised },
  // holidays-manual (client-app, 2026-10-25): 6/7 PASS, green checks, only the preview paths lacked ?m=2026-11; --from would rerun ~40 min of workers and checks.
  "preview-defect": { instruction: "Arbiter oblał tylko kryteria ekranowe z winy podglądu, a checki są zielone: zapisz w tym pliku preview z approved/brief.json z poprawką (query lub hash w ścieżkach, nowe ścieżki, motywy, timeout) i wznów ten sam job — bez pytania gracza, w trybie autonomicznym od razu. Zmiana kryterium, argv, auth albo reset to nowy job przez --from ze zgodą gracza.", command: previewFix },
  "preview-failed": { instruction: "Poprawiony podgląd nie wystartował albo nie zrobił zrzutów (ogon w handoffie); popraw plik preview i wznów ten sam job; attempt i zgoda bez zmian.", command: previewFix },
  triage: { instruction: "Dwie rundy poprawek nie spełniły kryteriów; zmień brief i zatwierdź nowy job.", command: revised },
  "target-moved": { instruction: "Cel zmienił się ponownie po ocenie; zatwierdź zmieniony brief w nowym jobie.", command: revised },
  "catchup-checks-failed": { instruction: "Kandydat po dogonieniu celu nie przeszedł oceny; zmień brief i zatwierdź nowy job.", command: revised },
  // profile-photos (client-app, 2026-10-28): z.ai 429 "Usage limit reached for 5 hour"; the subscription window resets on its own.
  "rate-limit": { instruction: "Model trafił w limit abonamentu i nie ma zapasu (fallback przy roli w pliku modeli); wznów ten sam job po resecie limitu.", command: resume },
  // interview-model-steps-revised (client-app, 2026-11-03): the base was red only 00:00–04:00 (a test bound to the time of day), and resume keeps the old base.
  environment: { instruction: "Czerwony check jest czerwony także na bazie joba: napraw środowisko (np. Docker, lokalna baza) i wznów ten sam job. Gdy winny jest kod bazy (np. test zależny od daty lub godziny), popraw go na main; wznowienie zostaje na starej bazie, więc przejdzie dopiero po ustąpieniu warunku albo w nowym jobie --from.", command: resume },
  "target-busy": { instruction: "W celu trwa operacja Git lub pozostał jej lock; sprawdź stan Git przed wznowieniem.", command: gitStatus },
  "target-dirty": { instruction: "Lokalne zmiany celu kolidują z kandydatem; sprawdź stan Git przed wznowieniem.", command: gitStatus },
  "target-branch": { instruction: "Cel jest na innej gałęzi; sprawdź stan Git i przywróć gałąź docelową przed wznowieniem.", command: gitStatus },
  "merge-conflict": { instruction: "Zadania joba mają konflikt; zatwierdź nowy brief zamiast powtarzać scalanie.", command: revised },
  "land-locked": { instruction: "Lądowanie jest zajęte lub własność locka jest nieznana; sprawdź kontroler przed wznowieniem.", command: status },
  "workspace-missing": { instruction: "Brakuje zapisanej przestrzeni pracy; sprawdź stan joba i jego ślady przed wznowieniem.", command: status },
  complete: { instruction: "Wynik jest sprawdzony i czeka na przyjęcie gracza.", command: status },
  "controller-running": { instruction: "Kontroler nadal pracuje; odczytaj jego bieżący stan.", command: status },
  "dispatch-uncertain": { instruction: "Nie można potwierdzić uruchomienia kontrolera; sprawdź zapisany job przed ponowieniem.", command: status },
  "controller-unknown": { instruction: "Nie można potwierdzić zatrzymania kontrolera; sprawdź job na pierwotnym hoście i serwerze.", command: status },
  "controller-stopped": { instruction: "Kontroler zatrzymał się, ale zapisany stan nie pozwala wznowić joba; sprawdź jego ślady i usuń przyczynę.", command: (c: Context) => `cat ${JSON.stringify(join(c.directory, "run.json"))}` },
  "processes-running": { instruction: "Kontroler zatrzymał się, ale procesy joba nie są potwierdzone jako zatrzymane; sprawdź je przed wznowieniem.", command: () => "ps -ax -o pid=,command=" },
  "state-invalid": { instruction: "Zapisany stan joba jest niespójny; sprawdź jego ślady i usuń przyczynę przed wznowieniem.", command: (c: Context) => `cat ${JSON.stringify(join(c.directory, "run.json"))}` },
  "consultation-interrupted": { instruction: "Kontroler konsultacji zatrzymał się; uzgodnij zapisany stan bez ponawiania modeli.", command: resume },
  "consultation-blocked": { instruction: "Konsultacja zatrzymała się z błędem; po usunięciu przyczyny rozpocznij nową rundę.", command: refresh },
  "consultation-decision": { instruction: "Konsultacja wymaga odpowiedzi gracza; zapisz ją w nowej rundzie.", command: (c: Context) => `${cli(c, "clarify")} --answer "Odpowiedź gracza"` },
  "consultation-ready": { instruction: "Propozycja jest gotowa; zamknij panel przed zatwierdzeniem wykonania.", command: (c: Context) => cli(c, "close") },
  "consultation-deliver": { instruction: "Propozycja jest gotowa; po go uruchom wykonanie z modelami wykonania.", command: (c: Context) => `${cli(c, "deliver")} --proposal ${c.digest} --models MODELE --go "Zatwierdzam propozycję"` },
} satisfies Record<string, { instruction: string; command: (context: Context) => string }>;
export type ExitReason = keyof typeof exitMap;
export const decisionReasons: readonly ExitReason[] = ["queen-refused", "worker-blocked", "decision", "brief-defect", "triage", "target-moved", "catchup-checks-failed", "merge-conflict"];
export function guidance(reason: ExitReason, context: Context) {
  const row = exitMap[reason];
  return { instruction: row.instruction, command: row.command(context) };
}
export function failureReason(message: string): ExitReason {
  if (/(?:^|:\s*|\n)merge-conflict:/.test(message)) return "merge-conflict";
  if (/(?:^|:\s*|\n)rate-limit:/.test(message)) return "rate-limit";
  const code = /^([a-z][a-z-]+):/.exec(message)?.[1];
  if (code && Object.hasOwn(exitMap, code)) return code as ExitReason;
  if (message.includes("Queen refused:")) return "queen-refused";
  if (message.includes("Worker blocked:")) return "worker-blocked";
  return "failure";
}
