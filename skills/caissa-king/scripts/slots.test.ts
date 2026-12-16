import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { processAlive } from "./recovery.ts";
import { acquireSlot, freeSlots, releaseSlot } from "./slots.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("a truncated holder file keeps the slot busy, the refusal names the slot, and nothing overwrites the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "caissa-slots-")); roots.push(dir);
  mkdirSync(join(dir, "slots"));
  writeFileSync(join(dir, "slots/0"), '{"job":');
  expect(() => acquireSlot(dir, "other", 1, () => false)).toThrow("slot 0: plik posiadacza nieczytelny");
  expect(readFileSync(join(dir, "slots/0"), "utf8")).toBe('{"job":');
  expect(acquireSlot(dir, "other", 2, () => false)).toBe(1); // the healthy slot is still handed out
  expect(readFileSync(join(dir, "slots/0"), "utf8")).toBe('{"job":');
  expect(existsSync(join(dir, "slots/0.tmp"))).toBe(false);
  const holder = JSON.parse(readFileSync(join(dir, "slots/1"), "utf8"));
  expect(holder).toMatchObject({ job: "other", pid: process.pid, host: hostname() });
  expect(typeof holder.at).toBe("number");
});

test("a claim left by a dead process on this host is taken over; live, foreign and pre-2026-11 claims refuse and survive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caissa-slots-")); roots.push(dir);
  mkdirSync(join(dir, "slots"));
  const dying = Bun.spawn(["/bin/sleep", "0"]);
  await dying.exited;
  expect(processAlive(dying.pid)).toBe(false);
  writeFileSync(join(dir, "slots/claim"), JSON.stringify({ pid: dying.pid, host: hostname(), at: Date.now() }));
  expect(acquireSlot(dir, "job", 1, () => false)).toBe(0); // takeover: the stale claim was replaced and released
  expect(readdirSync(join(dir, "slots"))).toEqual(["0"]);

  writeFileSync(join(dir, "slots/claim"), JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }));
  let refusal = "";
  try { acquireSlot(dir, "job", 1, () => false); } catch (error) { refusal = (error as Error).message; }
  expect(refusal).toContain("Inny deliver właśnie przydziela slot środowiska");
  expect(refusal).not.toContain("rm ");
  expect(readFileSync(join(dir, "slots/claim"), "utf8")).toContain(String(process.pid)); // the live claim is left for its owner

  writeFileSync(join(dir, "slots/claim"), JSON.stringify({ pid: dying.pid, host: "other-host", at: Date.now() }));
  expect(() => acquireSlot(dir, "job", 1, () => false)).toThrow("Inny deliver");
  writeFileSync(join(dir, "slots/claim"), ""); // pre-2026-11 claim: empty, no owner to prove
  expect(() => acquireSlot(dir, "job", 1, () => false)).toThrow("Inny deliver");
});

test("freeSlots counts neither unreadable nor null holder files as free; releaseSlot keeps unreadable files", () => {
  const dir = mkdtempSync(join(tmpdir(), "caissa-slots-")); roots.push(dir);
  mkdirSync(join(dir, "slots"));
  writeFileSync(join(dir, "slots/0"), '{"job":');
  expect(freeSlots(dir, 1, () => false)).toBe(0);
  writeFileSync(join(dir, "slots/0"), "null");
  expect(freeSlots(dir, 1, () => false)).toBe(0);
  writeFileSync(join(dir, "slots/0"), JSON.stringify({ job: "done", pid: 99999999, host: hostname(), at: 1 }));
  expect(freeSlots(dir, 1, () => false)).toBe(1);
  writeFileSync(join(dir, "slots/1"), '{"job":');
  releaseSlot(dir, 1, "job");
  expect(existsSync(join(dir, "slots/1"))).toBe(true); // ownership cannot be proven, so the file stays
  writeFileSync(join(dir, "slots/1"), JSON.stringify({ job: "job", pid: 1, host: hostname(), at: 1 }));
  releaseSlot(dir, 1, "job");
  expect(existsSync(join(dir, "slots/1"))).toBe(false);
});
