import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelFamily, validateModels, validateStageModel, withLightRoles, type Model } from "./outcome.ts";
import { validateCounselModels } from "./proposal.ts";
import { agentArgs, agentJSON, invokeAgent, preflightModels, type Usage } from "./runtime.ts";

// 2026-12-05 (gracz): Gemini through the unmodified agy CLI, in roles without write only.
const gemini: Model = { client: "agy", model: "gemini-4-neon-high" };
const sonnet: Model = { client: "omp", model: "anthropic/claude-sonnet-5-5" };
const glm: Model = { client: "omp", model: "zai/glm-5.3-flash" };
// Root anyOf, as the role schemas have; agy, like native Claude, needs an object root.
const reviewSchema = { anyOf: [{ type: "object", properties: { verdict: { enum: ["PASS", "FAIL"] } }, required: ["verdict"] }, { type: "object", properties: { blocked: { type: "string" } }, required: ["blocked"] }] };
const roots: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "caissa-agy-"));
  roots.push(root);
  mkdirSync(join(root, "evidence"));
  return root;
}
function stub(root: string, code: string) {
  const path = join(root, "agy");
  writeFileSync(path, `#!${process.execPath}\n${code}\n`);
  chmodSync(path, 0o755);
  process.env.PATH = root;
}
const result = (fields: object) => JSON.stringify({ event: "result", result: { conversation_id: "c", num_turns: 1, ...fields } });

test("agy models are the gemini family, only through agy, and never in a writable role", () => {
  expect(modelFamily(gemini)).toBe("gemini");
  expect(() => modelFamily({ client: "omp", model: "antigravity/gemini-4-neon-high" })).toThrow("not allowed");
  expect(() => modelFamily({ client: "agy", model: "claude-sonnet-5-5-low" })).toThrow("not allowed");
  const models = validateModels({ queen: gemini, worker: sonnet, arbiter: gemini }, false);
  expect(models.arbiter).toEqual(gemini);
  expect(() => validateModels({ queen: sonnet, worker: gemini, arbiter: glm }, false)).toThrow("read-only roles");
  expect(() => validateModels({ queen: sonnet, worker: sonnet, arbiter: glm, docs: gemini }, false)).toThrow("read-only roles");
  expect(() => validateModels({ queen: sonnet, worker: sonnet, arbiter: { ...gemini, thinking: "high" } }, false)).toThrow("thinking is rejected");
  expect(() => validateStageModel({ client: "agy", model: "gemini-4-carbon-high" }, "arbiter", true)).toThrow("not permitted in trial");
  expect(validateStageModel({ client: "agy", model: "gemini-4-hydrogen-low" }, "arbiter", true)).toMatchObject({ client: "agy" });
  expect(validateCounselModels({ king: sonnet, sage: gemini, queen: gemini }, false)).toMatchObject({ sage: gemini });
  // A gemini arbiter leaves claude free, so docs and maps default to Haiku.
  expect(withLightRoles(models).models).toMatchObject({ maps: { model: "anthropic/claude-haiku-5-5" }, docs: { model: "anthropic/claude-haiku-5-5" } });
});

test("agy argv denies every action but reading, sends the prompt on stdin and gives the schema an object root", () => {
  const args = agentArgs(gemini, "/x/prompt.md", "SECRET-PROMPT", false, reviewSchema);
  expect(args.join(" ")).not.toContain("SECRET-PROMPT");
  expect(args.at(-1)).toBe("--print=");
  expect(args).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-high", "--input-format", "stream-json", "--output-format", "stream-json"]));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
  expect(settings).toMatchObject({ useG1Credits: false, toolPermission: "request-review" });
  expect(settings.permissions.deny).toEqual(["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]);
  const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]!);
  expect(schema.type).toBe("object");
  expect(schema.anyOf).toBeUndefined();
  const none = JSON.parse(agentArgs(gemini, "/x/p.md", "x", false, undefined, "none").at(-2)!);
  expect(none.permissions.deny).toContain("read_file(*)");
  expect(agentArgs(gemini, "/x/p.md", "x", false)).not.toContain("--json-schema");
});

test("agy report is the structured output, usage comes from the result event, a failed turn throws with its error", async () => {
  const root = directory();
  // The stub fails unless the prompt arrives as one stream-json user message on stdin.
  stub(root, `
    const input = await Bun.stdin.text();
    const message = JSON.parse(input.trim());
    if (message.event !== "user" || message.message.content !== "OCEŃ") { console.error("bad stdin " + input); process.exit(9); }
    console.log(JSON.stringify({ event: "init", conversation_id: "c" }));
    console.log(${JSON.stringify(result({ status: "SUCCESS", response: "proza {\"verdict\":\"FAIL\"}", structured_output: { verdict: "PASS" }, usage: { input_tokens: 21, output_tokens: 5 } }))});
  `);
  const seen: Usage[] = [];
  const raw = await invokeAgent({ directory: root, label: "arbiter-1", cwd: root, role: "arbiter", model: gemini, instructions: "OCEŃ", schema: reviewSchema, onUsage: (usage) => seen.push(usage) });
  expect(agentJSON(raw, gemini)).toEqual({ verdict: "PASS" });
  expect(seen).toEqual([{ inputTokens: 21, outputTokens: 5, costUsd: null }]);
  expect(JSON.parse(readFileSync(join(root, "evidence", "arbiter-1.exit.json"), "utf8"))).toMatchObject({ client: "agy", family: "gemini", exit: 0 });

  // Exit 0 with a non-SUCCESS result is still a failed call, never a report.
  stub(root, `await Bun.stdin.text(); console.log(${JSON.stringify(result({ status: "ERROR", response: "częściowa", error: "model stream broke", finished_reason: "error" }))});`);
  await expect(invokeAgent({ directory: root, label: "arbiter-2", cwd: root, model: gemini, instructions: "x", schema: reviewSchema })).rejects.toThrow("arbiter-2 client exited 3: model stream broke");

  stub(root, `await Bun.stdin.text(); console.log(${JSON.stringify(result({ status: "ERROR", response: "", error: "429 RESOURCE_EXHAUSTED: rate limit" }))}); process.exit(3);`);
  await expect(invokeAgent({ directory: root, label: "arbiter-3", cwd: root, model: gemini, instructions: "x" })).rejects.toThrow("rate-limit: arbiter-3 agy/gemini-4-neon-high");
});

test("preflight asks agy which models the signed-in account has", () => {
  const root = directory();
  stub(root, `if (process.argv[2] !== "models") process.exit(7); console.log("Fetching available models...\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)");`);
  expect(() => preflightModels([gemini, { client: "agy", model: "gemini-4-hydrogen-low" }])).not.toThrow();
  expect(() => preflightModels([{ client: "agy", model: "gemini-4-carbon-high" }])).toThrow("not available in agy: gemini-4-carbon-high");
  stub(root, `console.error("not signed in"); process.exit(1);`);
  expect(() => preflightModels([gemini])).toThrow("Cannot verify agy login");
});
