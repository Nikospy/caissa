import "./test-home.ts";
import { expect, test } from "bun:test";
import { decisionReasons, exitMap, failureReason, guidance } from "./exits.ts";
import type { ExitReason } from "./exits.ts";

test("decision reasons require a revised brief and failures retain their classification", () => {
  const context = { project: "/tmp/player repo", id: "job", directory: "/tmp/state/job" };
  for (const reason of Object.keys(exitMap) as ExitReason[]) {
    const result = guidance(reason, context);
    if (decisionReasons.includes(reason)) {
      expect(result.command).toContain("--from job");
      expect(result.command).not.toContain(" resume ");
    }
  }
  expect(failureReason("I/O failed unexpectedly")).toBe("failure");
  expect(failureReason("author: Worker blocked: decision needed")).toBe("worker-blocked");
  expect(failureReason("target-busy: index.lock")).toBe("target-busy");
});
