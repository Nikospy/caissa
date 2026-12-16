import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeMap } from "./mapa.ts";
import { saveRun, type Run } from "./outcome.ts";
import { recordDiscussionFailure } from "./discussion.ts";
import { stopJob } from "./stop.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const call = (event: "start" | "end", id: string, label: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event, id, at: "2026-10-16T10:00:00.000Z", label, client: "omp", model: "openai-codex/gpt-6-luna", ...extra }) + "\n";

// Stub job: one consultation round (recon) and an execution with the queen plan and one worker; another job holds the consultation.
function job() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "caissa-mapa-")));
  roots.push(root);
  const consult = join(root, "wifi"), go = join(root, "wifi-go");
  mkdirSync(join(consult, "deliberation/1/packet"), { recursive: true }); mkdirSync(join(consult, "deliberation/1/evidence"));
  writeFileSync(join(consult, "deliberation.json"), JSON.stringify({ id: "wifi", revision: 1, phase: "awaiting-go" }));
  writeFileSync(join(consult, "deliberation/1/packet/request.json"), JSON.stringify({ intent: "iPad w Wi-Fi", models: { king: { client: "omp", model: "anthropic/claude-opus-5-5" } } }));
  writeFileSync(join(consult, "deliberation/1/evidence/recon.prompt.md"), "x".repeat(50_000));
  writeFileSync(join(consult, "deliberation/1/packet/recon.md"), "rozpoznanie gotowe");
  writeFileSync(join(consult, "calls.jsonl"), call("start", "r1", "recon", { round: 1, thinking: "low" }) + call("end", "r1", "recon", { round: 1, exit: 0, durationMs: 1000, costUsd: 0.25 }));
  mkdirSync(join(go, "evidence"), { recursive: true }); mkdirSync(join(go, "allocation")); mkdirSync(join(go, "approved"));
  writeFileSync(join(go, "approved/brief.json"), JSON.stringify({ goal: "Tryb Wi-Fi" }));
  writeFileSync(join(go, "allocation/plan.json"), JSON.stringify({ tasks: [{ id: "a" }] }));
  writeFileSync(join(go, "evidence/queen-0.prompt.md"), "zaplanuj </script><b>");
  writeFileSync(join(go, "evidence/worker-0-a.prompt.md"), "zrób zadanie a");
  writeFileSync(join(go, "evidence/queen-0.exit.json"), JSON.stringify({ argv: ["omp", "--print", "--thinking", "high", "--no-tools"] }));
  const end = { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read" }, { type: "toolCall", name: "read" }, { type: "toolCall", name: "edit" }, { type: "text", text: "zrobione a" }] }] };
  writeFileSync(join(go, "evidence/worker-0-a.stdout"), JSON.stringify({ type: "message" }) + "\n" + JSON.stringify(end) + "\n");
  writeFileSync(join(go, "calls.jsonl"), call("start", "q0", "queen-0") + call("end", "q0", "queen-0", { exit: 0 }) + call("start", "w0", "worker-0-a", { thinking: "low", prewalkInto: "openai-codex/gpt-6.1-sol" }));
  const run: { updatedAt: string; [key: string]: unknown } = { id: "wifi-go", approval: "go na propozycję wifi rewizja 1", phase: "worker", models: { worker: { client: "omp", model: "openai-codex/gpt-6-luna" } }, updatedAt: "" };
  return { consult, go, run };
}

const data = (directory: string) => {
  const html = readFileSync(join(directory, "mapa.html"), "utf8");
  return { html, data: JSON.parse(html.match(/<script type="application\/json" id="dane">([\s\S]*?)<\/script>/)![1]!) };
};

test("job state save writes a self-contained live map with calls, prompts, answers and tools", () => {
  const { go, run } = job();
  saveRun(go, run as Run);
  const { html, data: map } = data(go);
  expect(html).toContain(`<meta http-equiv="refresh" content="5">`);
  expect(html).not.toMatch(/https?:\/\//);
  expect(html).not.toContain("zaplanuj </script>");
  expect(map).toMatchObject({ job: "wifi-go", faza: "worker", trwa: true, cel: "Tryb Wi-Fi", linki: [{ href: "../wifi/mapa.html" }] });
  expect(map.ruchy.map((ruch: any) => [ruch.label, ruch.rola, ruch.trwa])).toEqual([["queen-0", "queen", false], ["worker-0-a", "worker", true]]);
  expect(map.ruchy[0].odpowiedz).toContain(`"id": "a"`);
  expect(map.ruchy[0].pytanie).toBe("zaplanuj </script><b>");
  expect(map.ruchy[0].thinking).toBe("high");
  expect(map.ruchy[1]).toMatchObject({ pytanie: "zrób zadanie a", odpowiedz: null, prewalkInto: "openai-codex/gpt-6.1-sol" });
  expect(map.figury[0]).toMatchObject({ rola: "worker", stan: "pracuje: worker-0-a", aktywny: true });

  writeFileSync(join(go, "calls.jsonl"), call("end", "w0", "worker-0-a", { exit: 0, durationMs: 5000, costUsd: 1 }), { flag: "a" });
  Object.assign(run, { phase: "complete", verdict: "PASS" }); saveRun(go, run as Run);
  const done = data(go);
  expect(done.html).not.toContain("http-equiv");
  expect(done.data).toMatchObject({ trwa: false, faza: "complete", stanOpis: "zakończone · arbiter: PASS" });
  expect(done.data.ruchy[1]).toMatchObject({ odpowiedz: "zrobione a", przebieg: "read ×2, edit ×1", czasMs: 5000, kosztUsd: 1 });
});

test("consultation map truncates long prompts and stops refreshing while awaiting go", () => {
  const { consult } = job();
  writeMap(join(consult, "deliberation/1"));
  const { html, data: map } = data(consult);
  expect(html).not.toContain("http-equiv");
  expect(map).toMatchObject({ faza: "go", intencja: "iPad w Wi-Fi", figury: [{ rola: "krol", stan: "zrobione · ruchów 1", thinking: "low" }] });
  expect(map.ruchy[0].odpowiedz).toBe("rozpoznanie gotowe");
  expect(map.ruchy[0].pytanie).toHaveLength(40_000 + "\n\n… [ucięte, całość 50000 znaków]".length);
  expect(map.ruchy[0].pytanie.endsWith("… [ucięte, całość 50000 znaków]")).toBe(true);
});

test("a resumed stage and check link show the newest evidence rather than old errors", () => {
  const { go, run } = job();
  writeFileSync(join(go, "calls.jsonl"),
    call("start", "old", "worker-0-a") + call("end", "old", "worker-0-a", { exit: 128, problem: "old timeout" }) +
    call("start", "new", "worker-0-a", { at: "2026-10-16T10:01:00.000Z" }) +
    call("end", "new", "worker-0-a", { exit: 0, durationMs: 20 }));
  writeFileSync(join(go, "evidence/checks-0.json"), JSON.stringify([{ exit: 0, stderr: "latest-check.stderr" }]));
  Object.assign(run, { phase: "complete" });
  saveRun(go, run as Run);
  const { data: map } = data(go);
  expect(map.ruchy).toHaveLength(1);
  expect(map.ruchy[0]).toMatchObject({ id: "new", exit: 0, problem: null, czasMs: 20, odpowiedz: "zrobione a" });
  expect(map.linki).toContainEqual({ nazwa: "najnowsze kontrole", href: "evidence/checks-0.json" });
});

test("a stopped job gets a map that shows the stop", async () => {
  const { go, run } = job();
  writeFileSync(join(go, "run.json"), JSON.stringify({ ...run, version: 1, project: dirname(go), token: "t", host: hostname(), attempt: 0, updatedAt: new Date().toISOString() }));
  await stopJob(go, "SIGTERM");
  const { data: map } = data(go);
  expect(map).toMatchObject({ stan: "blocked", blad: "Kontroler zatrzymany przez SIGTERM." });
});

test("a consultation failure through blockState redraws the deliberation map", () => {
  const { consult } = job();
  const state = JSON.parse(readFileSync(join(consult, "deliberation.json"), "utf8"));
  writeFileSync(join(consult, "deliberation.json"), JSON.stringify({ ...state, token: "owner", host: hostname() }));
  recordDiscussionFailure(consult, "owner", new Error("model died"), false);
  const { data: map } = data(consult);
  expect(map).toMatchObject({ stan: "blocked", blad: "model died" });
});

test("a broken job directory never throws from the map writer", () => {
  expect(() => writeMap(join(tmpdir(), "caissa-mapa-missing", "nothing"))).not.toThrow();
});
