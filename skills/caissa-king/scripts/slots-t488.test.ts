import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { processAlive } from "./recovery.ts";
import { acquireSlot, withHeavyLock } from "./slots.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("T488: a live twin of the same job refuses with the status command; its own pid and a dead twin do not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caissa-slots-")); roots.push(dir);
  const sleeper = Bun.spawn(["/bin/sleep", "30"]);
  const twin = { refusal: "Job same już się przygotowuje; Sprawdź: caissa status repo --id same", busy: (holder: { pid: number; host: string }) => holder.pid !== process.pid && holder.host === hostname() && processAlive(holder.pid) };
  try {
    mkdirSync(join(dir, "slots"));
    writeFileSync(join(dir, "slots/0"), JSON.stringify({ job: "same", pid: sleeper.pid, host: hostname(), at: Date.now() }));
    expect(() => acquireSlot(dir, "same", 1, () => false, undefined, twin)).toThrow("caissa status repo --id same");
    expect(JSON.parse(readFileSync(join(dir, "slots/0"), "utf8")).pid).toBe(sleeper.pid); // the first start keeps its slot
    expect(existsSync(join(dir, "slots/claim"))).toBe(false);
    writeFileSync(join(dir, "slots/0"), JSON.stringify({ job: "same", pid: process.pid, host: hostname(), at: Date.now() }));
    expect(acquireSlot(dir, "same", 1, () => false, undefined, twin)).toBe(0);
  } finally { sleeper.kill(); await sleeper.exited; }
  writeFileSync(join(dir, "slots/0"), JSON.stringify({ job: "same", pid: sleeper.pid, host: hostname(), at: Date.now() }));
  expect(acquireSlot(dir, "same", 1, () => false, undefined, twin)).toBe(0); // the twin died: the slot is taken over
});

test("T488: the heavy lock runs steps one at a time, announces the wait once, and takes over a dead owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caissa-heavy-")); roots.push(dir);
  const path = join(dir, "sub/heavy.lock"), order: string[] = [], told: string[] = [];
  const first = withHeavyLock(path, async () => { order.push("a+"); await Bun.sleep(150); order.push("a-"); }, undefined, 20);
  await Bun.sleep(30);
  await Promise.all([first, withHeavyLock(path, async () => { order.push("b+"); order.push("b-"); }, (owner) => told.push(owner), 20)]);
  expect(order).toEqual(["a+", "a-", "b+", "b-"]);
  expect(told).toHaveLength(1);
  expect(existsSync(path)).toBe(false);
  const dying = Bun.spawn(["/bin/sleep", "0"]);
  await dying.exited;
  writeFileSync(path, JSON.stringify({ pid: dying.pid, host: hostname(), at: Date.now() }));
  expect(await withHeavyLock(path, async () => "ran", undefined, 20)).toBe("ran");
});
