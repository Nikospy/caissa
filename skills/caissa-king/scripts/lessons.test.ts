import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lessonsWordBudget, selectLessons } from "./lessons.ts";
import checkGuard, { checkGuardEnv, checkGuardMarker, repeatNudgeMarker } from "./omp-check-guard.ts";

const temporary: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "caissa-lessons-"));
  temporary.push(path);
  return path;
}
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function writeLessons(root: string, content: string) {
  mkdirSync(join(root, "context/foundation"), { recursive: true });
  writeFileSync(join(root, "context/foundation/lessons.md"), content);
}

const sampleBrief = {
  goal: "Fix invoice tax rounding in checkout",
  inputs: ["context/changes/billing/plan.md"],
  outputs: ["src/billing/invoice.ts", "src/billing/invoice.test.ts"],
  checks: [{ name: "billing-test", argv: ["bun", "test", "src/billing"] }],
};

test("selectLessons returns verbatim content when under budget", () => {
  const root = directory();
  const content = "  ## Keep facts\nNever drop tax fields from invoices.\n  ";
  writeLessons(root, content);
  const result = selectLessons(root, sampleBrief);
  expect(result).toEqual({
    text: content.trim(),
    totalWords: 9,
    selectedWords: 9,
    truncated: false,
  });
  expect(result.warning).toBeUndefined();
});

test("selectLessons handles missing, empty and symlinked lessons.md without throwing", () => {
  const root = directory();
  expect(selectLessons(root, sampleBrief)).toEqual({
    text: "",
    totalWords: 0,
    selectedWords: 0,
    truncated: false,
  });

  writeLessons(root, "   \n\t\n  ");
  expect(selectLessons(root, sampleBrief)).toEqual({
    text: "",
    totalWords: 0,
    selectedWords: 0,
    truncated: false,
  });

  const external = directory();
  const secret = join(external, "secret.md");
  writeFileSync(secret, "## Lesson\nShould never be followed via symlink.\n");
  const symRoot = directory();
  mkdirSync(join(symRoot, "context/foundation"), { recursive: true });
  symlinkSync(secret, join(symRoot, "context/foundation/lessons.md"));
  expect(selectLessons(symRoot, sampleBrief)).toEqual({
    text: "",
    totalWords: 0,
    selectedWords: 0,
    truncated: false,
  });
});

test("selectLessons ignores lessons under a symlinked parent, with NUL bytes or invalid UTF-8", () => {
  const outside = directory();
  writeLessons(outside, "## Secret\nleak");
  const linked = directory();
  symlinkSync(join(outside, "context"), join(linked, "context"));
  expect(selectLessons(linked, sampleBrief).text).toBe("");
  const nul = directory();
  writeLessons(nul, "## A\nok\u0000bad");
  expect(selectLessons(nul, sampleBrief).text).toBe("");
  const bad = directory();
  mkdirSync(join(bad, "context/foundation"), { recursive: true });
  writeFileSync(join(bad, "context/foundation/lessons.md"), Buffer.from([0x23, 0x20, 0xff, 0xfe]));
  expect(selectLessons(bad, sampleBrief).text).toBe("");
});

test("selectLessons caps characters even when the word count fits", () => {
  const root = directory();
  writeLessons(root, `## Blob\n${"QUJD".repeat(5000)}\n\n## Tax\nRound invoice tax per line.`);
  const result = selectLessons(root, sampleBrief);
  expect(result.totalWords).toBeLessThanOrEqual(lessonsWordBudget);
  expect(result.truncated).toBe(true);
  expect(result.text.length).toBeLessThanOrEqual(lessonsWordBudget * 12);
  expect(result.text).toContain("Round invoice tax per line.");
});

test("selectLessons does not split a ## line inside a code fence", () => {
  const root = directory();
  const fenced = "## Shell\n```sh\n## not a heading invoice tax\necho ok\n```";
  writeLessons(root, `${fenced}\n\n## Other\n${"filler words here ".repeat(120)}`);
  const result = selectLessons(root, sampleBrief, 40);
  expect(result.text).toBe(fenced);
});

test("selectLessons over budget selects relevant sections with recency tie-break and keeps file order", () => {
  const root = directory();
  const filler = (label: string, count: number) => Array.from({ length: count }, (_, i) => `${label}${i}`).join(" ");
  const sections = [
    `## Old unrelated alpha\n${filler("alpha", 90)}`,
    `## Invoice rounding rule\nAlways round invoice tax in billing before totals. ${filler("bill", 60)}`,
    `## Middle unrelated beta\n${filler("beta", 90)}`,
    `## Checkout precision\nCheckout rounding uses decimal cents. ${filler("chk", 60)}`,
    `## Newest unrelated gamma\n${filler("gamma", 90)}`,
  ];
  writeLessons(root, sections.join("\n\n"));

  const result = selectLessons(root, sampleBrief, 250);
  expect(result.truncated).toBe(true);
  expect(result.totalWords).toBeGreaterThan(250);
  expect(result.selectedWords).toBeLessThanOrEqual(250);
  expect(result.warning).toBe(
    `context/foundation/lessons.md ma ${result.totalWords} słów (budżet promptu: 250); wybrano najtrafniejsze lekcje zamiast blokować job — rozważ przycięcie (10x-lesson).`,
  );
  // Both relevant sections chosen and kept in original file order.
  const invoicePos = result.text.indexOf("## Invoice rounding rule");
  const checkoutPos = result.text.indexOf("## Checkout precision");
  expect(invoicePos).toBeGreaterThanOrEqual(0);
  expect(checkoutPos).toBeGreaterThan(invoicePos);
  // Remaining budget (~110 words) goes to newest unrelated section (gamma) over older alpha/beta.
  expect(result.text).toContain("## Newest unrelated gamma");
  expect(result.text).not.toContain("## Old unrelated alpha");
  expect(result.text).not.toContain("## Middle unrelated beta");
});

test("selectLessons splits bullet and paragraph blocks when file has no ## headings", () => {
  const root = directory();
  const blocks = [
    `- Legacy caching note: ${"cache ".repeat(40)}`,
    `- Invoice tax rule: verify billing totals on checkout. ${"ledger ".repeat(20)}`,
    `- Another unrelated note: ${"socket ".repeat(40)}`,
    `- Recent general tip: ${"recent ".repeat(20)}`,
  ];
  writeLessons(root, blocks.join("\n"));

  const result = selectLessons(root, sampleBrief, 65);
  expect(result.truncated).toBe(true);
  expect(result.selectedWords).toBeLessThanOrEqual(65);
  expect(result.text).toContain("Invoice tax rule");
  expect(result.text).toContain("Recent general tip");
  expect(result.text).not.toContain("Legacy caching note");
});

test("selectLessons trims a single huge entry to budgetWords with ellipsis", () => {
  const root = directory();
  const huge = Array.from({ length: lessonsWordBudget + 50 }, (_, i) => `lekcja${i}`).join(" ");
  writeLessons(root, huge);

  const result = selectLessons(root, sampleBrief);
  expect(result.truncated).toBe(true);
  expect(result.totalWords).toBe(lessonsWordBudget + 50);
  expect(result.selectedWords).toBe(lessonsWordBudget);
  expect(result.text.endsWith("…")).toBe(true);
  expect(result.warning).toContain(`ma ${lessonsWordBudget + 50} słów (budżet promptu: ${lessonsWordBudget})`);
});

test("omp-check-guard preserves full-check blocking and emits a one-time non-blocking nudge on 3x failing bash command", () => {
  type Handler = (event: Record<string, unknown>) => { block?: boolean; reason?: string; content?: { type: string; text?: string }[] } | undefined;
  const original = process.env[checkGuardEnv];
  const load = (checks: unknown[]) => {
    const handlers = new Map<string, Handler>();
    process.env[checkGuardEnv] = JSON.stringify(checks);
    (checkGuard as (pi: unknown) => void)({ on: (name: string, handler: Handler) => handlers.set(name, handler) });
    return handlers;
  };
  try {
    const on = load([{ name: "lint", argv: ["npm", "run", "lint"] }]);
    let id = 0;
    const runBash = (command: string, text: string, isError = false) => {
      const callId = String(++id);
      const callVerdict = on.get("tool_call")!({ type: "tool_call", toolName: "bash", toolCallId: callId, input: { command } });
      if (callVerdict?.block) return { callVerdict, resultVerdict: undefined };
      const resultVerdict = on.get("tool_result")!({
        type: "tool_result",
        toolName: "bash",
        toolCallId: callId,
        content: [{ type: "text", text }],
        isError,
      });
      return { callVerdict, resultVerdict };
    };

    // Existing full-check repeat blocking still works.
    expect(runBash("npm run lint", "1 error\nExit code: 1").callVerdict).toBeUndefined();
    const blocked = runBash("npm run lint", "never runs");
    expect(blocked.callVerdict?.block).toBe(true);
    expect(blocked.callVerdict?.reason).toContain(checkGuardMarker);

    // Passing commands never nudge.
    for (let i = 0; i < 4; i++) {
      const ok = runBash("bun test src/ok.test.ts", "1 pass\nExit code: 0");
      expect(ok.callVerdict).toBeUndefined();
      expect(ok.resultVerdict).toBeUndefined();
    }

    // 3x identical failing non-check bash command (normalizing whitespace) emits soft hint ONCE without ever blocking.
    const fail1 = runBash("bun test  src/fail.test.ts", "assertion failed\nExit code: 1");
    expect(fail1.callVerdict).toBeUndefined();
    expect(fail1.resultVerdict).toBeUndefined();

    // Cancelled/timed-out command is ignored and does not count as a failure.
    const timedOut = runBash("bun test src/fail.test.ts", "Command timed out after 30s", true);
    expect(timedOut.callVerdict).toBeUndefined();
    expect(timedOut.resultVerdict).toBeUndefined();

    const fail2 = runBash("bun test src/fail.test.ts ", "still failing\nexited with code 2");
    expect(fail2.callVerdict).toBeUndefined();
    expect(fail2.resultVerdict).toBeUndefined();

    const fail3 = runBash("  bun test src/fail.test.ts", "boom", true);
    expect(fail3.callVerdict).toBeUndefined(); // NEVER blocks!
    expect(fail3.resultVerdict?.content).toHaveLength(2);
    expect(fail3.resultVerdict?.content?.[0]).toEqual({ type: "text", text: "boom" });
    expect(fail3.resultVerdict?.content?.[1]?.text).toContain(repeatNudgeMarker);
    expect(fail3.resultVerdict?.content?.[1]?.text).toContain("3×");

    // 4th failing run is STILL allowed (not blocked) and NOT nudged again.
    const fail4 = runBash("bun test src/fail.test.ts", "boom again\nExit code: 1");
    expect(fail4.callVerdict).toBeUndefined();
    expect(fail4.resultVerdict).toBeUndefined();

    // A successful run whose log quotes "exit code 1" in the middle is not a failure.
    for (let i = 0; i < 3; i++) {
      expect(runBash("bun test src/log.test.ts", "child: exit code: 1 (expected)\nall good\n1 pass\nExit code: 0").resultVerdict).toBeUndefined();
    }

    // Sliding window of 6: failures pushed outside the last 6 bash calls do not accumulate.
    expect(runBash("bun test src/window.test.ts", "fail\nExit code: 1").resultVerdict).toBeUndefined();
    expect(runBash("bun test src/window.test.ts", "fail\nExit code: 1").resultVerdict).toBeUndefined();
    for (let i = 0; i < 5; i++) {
      expect(runBash(`echo step ${i}`, "ok").resultVerdict).toBeUndefined();
    }
    expect(runBash("bun test src/window.test.ts", "fail\nExit code: 1").resultVerdict).toBeUndefined();
  } finally {
    if (original === undefined) delete process.env[checkGuardEnv];
    else process.env[checkGuardEnv] = original;
  }
});
