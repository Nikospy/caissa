import "./test-home.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import catalog from "../models.json";
import { modelFamily, validateModels, withLightRoles, type Model } from "./outcome.ts";
import { validateCounselModels } from "./proposal.ts";
import { agentArgs, preflightModels } from "./runtime.ts";

const omp = (model: string): Model => ({ client: "omp", model });
const families = [omp("openai-codex/gpt-6-luna"), omp("anthropic/claude-haiku-5-5"), omp("xai-oauth/grok-4.7"), omp("zai/glm-5.3-flash")];
const models = { queen: families[0], worker: families[0], arbiter: families[1] };
const counsel = { king: families[0], sage: families[3], queen: families[1] };
const roots: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("only catalog selectors are accepted, with provider-derived families", () => {
  expect(families.map(modelFamily)).toEqual(["openai", "claude", "grok", "glm"]);
  for (const [provider, entry] of Object.entries(catalog)) {
    // A provider with its own client (agy) is reachable only through it, never as an omp selector.
    const client = (entry as { client?: string }).client;
    for (const id of Object.keys(entry.models)) expect(modelFamily(client === "agy" ? { client: "agy", model: id } : omp(`${provider}/${id}`))).toBe(entry.family);
  }
  for (const selector of ["openai-codex/not-listed", "openai/gpt-6-luna", "anthropic/haiku", "grok-4.7", "zai/glm-5.3/extra", "__proto__/x", "openai-codex/toString"]) {
    expect(() => validateModels({ ...models, worker: omp(selector) }, false)).toThrow("not allowed");
  }
  expect(() => validateModels({ ...models, queen: { client: "claude", model: "claude-unknown" } }, false)).toThrow("not allowed");
});

test("arbiter independence covers every pair of the four provider families", () => {
  for (const worker of families) for (const arbiter of families) {
    const validate = () => validateModels({ ...models, worker, arbiter }, false);
    if (worker === arbiter) expect(validate).toThrow("different model family");
    else expect(validate().arbiter).toEqual(arbiter);
  }
  expect(() => validateModels({ ...models, worker: families[1], arbiter: { client: "claude", model: "haiku" } }, false)).toThrow("different model family");
});

test("a role fallback is one same-client model and keeps worker and arbiter families apart", () => {
  const [openai, claude, grok, glm] = families;
  const valid = { ...models, worker: { ...openai!, fallback: glm }, arbiter: { ...claude!, fallback: grok } };
  expect(validateModels(valid, false)).toEqual(valid);
  expect(() => validateModels({ ...models, worker: { ...openai!, fallback: claude } }, false)).toThrow("and fallbacks");
  expect(() => validateModels({ ...models, arbiter: { ...claude!, fallback: openai } }, false)).toThrow("and fallbacks");
  expect(() => validateModels({ ...models, worker: { ...openai!, fallback: { client: "claude", model: "haiku" } }, arbiter: grok }, false)).toThrow("same client");
  expect(() => validateModels({ ...models, worker: { ...openai!, fallback: { ...glm!, fallback: grok } } }, false)).toThrow("without its own fallback");
});

test("optional maps and docs roles take the stage validation; docs keeps the worker client and stays apart from the arbiter", () => {
  const [openai, claude, grok] = families;
  const light = { ...models, worker: claude!, arbiter: grok!, maps: claude!, docs: claude! };
  expect(validateModels(light, false)).toEqual(light);
  expect(validateModels({ ...models, maps: grok }, false).maps).toEqual(grok);
  expect(() => validateModels({ ...models, maps: omp("anthropic/haiku") }, false)).toThrow("not allowed");
  expect(() => validateModels({ ...models, docs: { client: "omp" } }, false)).toThrow("Missing explicit model for docs");
  expect(() => validateModels({ ...models, docs: omp("anthropic/claude-opus-5-5") }, true)).toThrow("not permitted in trial");
  expect(() => validateModels({ ...models, docs: claude }, false)).toThrow("different model family than the worker and docs");
  expect(() => validateModels({ ...light, docs: { client: "claude", model: "haiku" } }, false)).toThrow("docs must use the same client as worker");
  expect(validateModels({ ...models, worker: openai!, arbiter: claude!, maps: { client: "claude", model: "haiku" } }, false).maps?.client).toBe("claude");
});

test("maps and docs default to light models of the worker client, and docs stays apart from the arbiter families", () => {
  const [luna, haiku, grok, glm] = families, native = (model: string): Model => ({ client: "claude", model });
  const light = (worker: Model, arbiter: Model, extra: object = {}) => withLightRoles(validateModels({ queen: worker, worker, arbiter, ...extra }, false));
  expect(light(luna!, grok!)).toMatchObject({ models: { maps: haiku, docs: haiku }, warning: undefined });
  expect(light(luna!, haiku!)).toMatchObject({ models: { maps: haiku, docs: luna }, warning: undefined });
  expect(light(glm!, { ...grok!, fallback: haiku })).toMatchObject({ models: { maps: haiku, docs: luna } });
  // Native claude takes the alias from the catalog; its arbiter can never be claude, so docs always fits.
  expect(light(native("opus"), luna!).models).toMatchObject({ maps: native("haiku"), docs: native("haiku") });
  // Arbiter with both families leaves docs no free light family: the worker keeps docs tasks and one warning says why.
  const both = light(glm!, { ...luna!, fallback: haiku });
  expect(both.models).toMatchObject({ maps: haiku });
  expect(Object.keys(both.models)).not.toContain("docs");
  expect(both.warning).toContain("rodziny arbitra (openai, claude)");
  // Explicit roles win, and an explicit docs needs no warning even when no default would fit.
  expect(light(glm!, haiku!, { maps: grok, docs: glm }).models).toMatchObject({ maps: grok, docs: glm });
  expect(light(glm!, { ...luna!, fallback: haiku }, { docs: glm })).toMatchObject({ models: { docs: glm }, warning: undefined });
});

// 2026-11-10: seven client-app jobs raised docs to Sonnet in models.json; docs stays on the light catalog.
test("an explicit docs model outside the light catalog is refused with the allowed names; Haiku passes, a missing docs settles as before", () => {
  const [luna, haiku, grok] = families;
  const light = (extra: object) => () => withLightRoles(validateModels({ queen: luna, worker: luna, arbiter: grok, ...extra }, false));
  const refusal = "Rola docs przyjmuje tylko lekki model (anthropic/claude-haiku-5-5, openai-codex/gpt-6-luna, zai/glm-5.3-flash), a plik modeli podaje anthropic/claude-sonnet-5-5";
  expect(light({ docs: omp("anthropic/claude-sonnet-5-5") })).toThrow(refusal);
  expect(light({ docs: { ...haiku!, fallback: omp("anthropic/claude-sonnet-5-5") } })).toThrow(refusal);
  expect(light({ docs: { ...haiku!, prewalkInto: "anthropic/claude-sonnet-5-5" } })).toThrow(refusal);
  expect(() => withLightRoles(validateModels({ queen: grok, worker: { client: "claude", model: "sonnet" }, arbiter: grok, docs: { client: "claude", model: "sonnet" } }, false))).toThrow(refusal);
  expect(light({ docs: haiku })().models.docs).toEqual(haiku);
  expect(light({})()).toMatchObject({ models: { docs: haiku }, warning: undefined });
});

test("sage warning follows the native conversation king, not the OMP king stage", () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(validateCounselModels({ ...counsel, sage: families[0] }, false).sage).toEqual(families[0]);
    expect(warning).not.toHaveBeenCalled();
    expect(validateCounselModels({ ...counsel, sage: families[1] }, false).sage).toEqual(families[1]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("native conversation king"));
  } finally { warning.mockRestore(); }
});

test("thinking is optional per OMP role and rejected for native claude", () => {
  const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
  const allowed = `thinking for worker must be one of: ${thinkingLevels.join(", ")}.`;
  expect(validateModels(models, false)).toEqual(models);
  expect(validateCounselModels(counsel, false)).toEqual(counsel);
  expect(validateModels(models, false).queen.thinking).toBeUndefined();
  expect(validateCounselModels(counsel, true).sage.thinking).toBeUndefined();
  for (const thinking of thinkingLevels) {
    for (const role of ["queen", "worker", "arbiter"] as const) {
      const stage = { ...models[role], thinking };
      expect(validateModels({ ...models, [role]: stage }, role === "queen")[role]).toEqual(stage);
    }
    for (const role of ["king", "sage", "queen"] as const) {
      const stage = { ...counsel[role], thinking, ...(role === "king" ? { timeoutMs: 1_500 } : {}) };
      expect(validateCounselModels({ ...counsel, [role]: stage }, false)[role]).toEqual(stage);
    }
  }
  const kept = validateCounselModels({ ...counsel, queen: { ...counsel.queen, timeoutMs: 900, thinking: "high" } }, true);
  expect(kept.queen).toEqual({ ...counsel.queen, timeoutMs: 900, thinking: "high" });
  expect(kept.king).toEqual(counsel.king);
  expect("thinking" in kept.sage).toBe(false);
  for (const thinking of [null, 1, false, {}, [], "ultra", "Medium", ""] as unknown[]) {
    expect(() => validateModels({ ...models, worker: { ...models.worker, thinking: thinking as Model["thinking"] } }, false)).toThrow(allowed);
    expect(() => validateCounselModels({ ...counsel, sage: { ...counsel.sage, thinking: thinking as Model["thinking"] } }, false)).toThrow("thinking for sage must be one of: off, minimal, low, medium, high, xhigh, max, auto.");
  }
  for (const role of ["queen", "arbiter"] as const) {
    expect(() => validateModels({ ...models, [role]: { ...models[role], thinking: null as unknown as Model["thinking"] } }, false)).toThrow(`thinking for ${role} must be one of:`);
  }
  expect(() => validateCounselModels({ ...counsel, king: { ...counsel.king, thinking: "maxx" as Model["thinking"] } }, false)).toThrow("thinking for king must be one of:");
  for (const role of ["queen", "worker", "arbiter"] as const) {
    expect(() => validateModels({ ...models, [role]: { client: "claude", model: "haiku", thinking: "low" } }, false)).toThrow(`native claude client on ${role}`);
    expect(() => validateModels({ ...models, [role]: { client: "claude", model: "haiku", thinking: null as unknown as Model["thinking"] } }, false)).toThrow(`native claude client on ${role}`);
  }
  for (const role of ["king", "sage", "queen"] as const) {
    expect(() => validateCounselModels({ ...counsel, [role]: { client: "claude", model: "haiku", thinking: "off" } }, false)).toThrow(`native claude client on ${role}`);
  }
  expect(validateModels({ ...models, queen: { client: "claude", model: "haiku" } }, false).queen).toEqual({ client: "claude", model: "haiku" });
});

test("trial rejects every restricted model at every stage and prewalk destination", () => {
  for (const selector of ["openai-codex/gpt-6-astra", "anthropic/claude-opus-5-5", "anthropic/claude-mythos-5-1"]) {
    const model = omp(selector);
    for (const role of ["queen", "worker", "arbiter"]) expect(() => validateModels({ ...models, [role]: model }, true)).toThrow("trial");
    for (const role of ["king", "sage", "queen"]) expect(() => validateCounselModels({ ...counsel, [role]: model }, true)).toThrow("trial");
    expect(() => validateModels({ ...models, worker: { ...models.worker, prewalkInto: model.model } }, true)).toThrow("trial");
    expect(validateModels({ ...models, queen: model }, false).queen).toEqual(model);
  }
  expect(() => validateModels({ ...models, queen: { client: "claude", model: "opus" } }, true)).toThrow("trial");
  for (const model of families) expect(validateModels({ ...models, queen: model }, true).queen).toEqual(model);
});

test("prewalk is per writable OMP stage and preserves arbiter independence after the handoff", () => {
  const worker = { ...families[0], prewalkInto: families[3].model };
  expect(validateModels({ ...models, worker }, true).worker.prewalkInto).toBe(families[3].model);
  expect(validateModels({ ...models, worker: { ...worker, prewalkInto: families[0].model } }, true).worker.prewalkInto).toBe(families[0].model);
  for (const role of ["queen", "arbiter"]) expect(() => validateModels({ ...models, [role]: { ...models.arbiter, prewalkInto: worker.prewalkInto } }, false)).toThrow("read-only");
  for (const role of ["king", "sage", "queen"]) expect(() => validateCounselModels({ ...counsel, [role]: worker }, false)).toThrow("read-only");
  expect(() => validateModels({ ...models, worker: { ...worker, prewalkInto: "zai/unknown" } }, false)).toThrow("not allowed");
  expect(() => validateModels({ ...models, worker: { ...worker, prewalkInto: families[1].model } }, false)).toThrow("prewalk target");
  expect(() => validateModels({ ...models, worker: { client: "claude", model: "haiku", prewalkInto: worker.prewalkInto }, arbiter: families[0] }, false)).toThrow("native client");
  const args = agentArgs(worker, "prompt.md", "implement", true);
  expect(args).toContain("--print");
  expect(args).toContain("--prewalk");
  expect(args[args.indexOf("--prewalk-into") + 1]).toBe(worker.prewalkInto);
  expect(args[args.indexOf("--tools") + 1].split(",")).toContain("todo");
  expect(args[args.indexOf("--tools") + 1].split(",")).toEqual(["read", "glob", "grep", "write", "edit", "bash", "todo"]);
  expect(args[args.indexOf("--config") + 1]).toMatch(/omp-no-model-fallback\.yml$/);
  expect(args).not.toContain("--no-prewalk");
  expect(agentArgs(families[0], "prompt.md", "read")).toContain("--no-prewalk");
  expect(() => agentArgs(worker, "prompt.md", "read")).toThrow("read-only");
});

function stubCatalog(mode: "ok" | "empty" | "exit" | "malformed" = "ok") {
  const root = mkdtempSync(join(tmpdir(), "caissa-models-"));
  roots.push(root);
  const log = join(root, "calls.jsonl");
  const selectors = families.map(model => model.model);
  writeFileSync(join(root, "omp"), `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';\nconst args=process.argv.slice(2); appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');\nif(args[0]!=='models'||args[2]!=='--json') process.exit(91);\nconst provider=args[1];\nif(provider==='zai'&&${JSON.stringify(mode)}==='exit') process.exit(1);\nif(provider==='zai'&&${JSON.stringify(mode)}==='malformed'){console.log('bad json');process.exit(0);}\nconsole.log(JSON.stringify({models:provider==='zai'&&${JSON.stringify(mode)}==='empty'?[]:${JSON.stringify(selectors)}.filter(s=>s.startsWith(provider+'/')).map(selector=>({selector}))}));\n`);
  chmodSync(join(root, "omp"), 0o755);
  process.env.PATH = root;
  return log;
}

test("preflight checks each used provider, including the prewalk target, once", () => {
  const log = stubCatalog();
  preflightModels([{ ...families[0], prewalkInto: families[3].model }, families[1], families[2], families[0]]);
  expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["models", "openai-codex", "--json"], ["models", "zai", "--json"], ["models", "anthropic", "--json"], ["models", "xai-oauth", "--json"],
  ]);
});

for (const mode of ["empty", "exit", "malformed"] as const) test(`preflight refuses ${mode} target catalog/login without fallback`, () => {
  const log = stubCatalog(mode);
  expect(() => preflightModels([{ ...families[0], prewalkInto: families[3].model }])).toThrow(/zai/);
  expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)[0])).toEqual(["models", "models"]);
});

test("unlisted selectors fail before any catalog or model process", () => {
  const log = stubCatalog();
  expect(() => preflightModels([omp("openai-codex/unlisted")])).toThrow("not allowed");
  expect(() => readFileSync(log)).toThrow();
});
