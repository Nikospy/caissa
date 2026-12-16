import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { processAlive } from "./recovery.ts";

// Environment slots: each job of one repo gets CAISSA_SLOT=<n> and the project maps it to its own local database and ports.
// Why: client-app runs `supabase db reset` in setup, preview.reset and worker tests on one container, so a second job would wipe the first one's database mid-check.
// The project declares how many slots it isolates; without the file one job at a time. At most 3 (player's decision, 2026-10-26).
export const slotsFile = "caissa-slots.json";
export type SlotHolder = { job: string; pid: number; host: string; at: number };

export function declaredSlots(project: string): number {
  const shown = Bun.spawnSync(["git", "-C", project, "show", `HEAD:${slotsFile}`], { stdout: "pipe", stderr: "pipe" });
  if (shown.exitCode !== 0) return 1;
  let slots: unknown;
  try { slots = (JSON.parse(shown.stdout.toString()) as { slots?: unknown }).slots; } catch { slots = undefined; }
  if (slots !== 1 && slots !== 2 && slots !== 3) throw new Error(`${slotsFile} w HEAD: "slots" musi być 1, 2 albo 3, np. {"slots": 2}.`);
  return slots;
}

// undefined = no file, so the slot is free; "unreadable" = a file exists but yields no holder (truncated or junk write), so the slot stays busy.
export const holderAt = <T extends object = SlotHolder>(path: string): T | "unreadable" | undefined => {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable"; }
  try { const parsed: unknown = JSON.parse(text); return parsed && typeof parsed === "object" ? parsed as T : "unreadable"; } catch { return "unreadable"; }
};

// A slot is free when its holder is dead; `live` decides that (job state, or the claiming process before the job exists).
// `preferred` is the job's own slot on resume: its worktrees were set up for it.
// `twin` flags a holder of the same job that is still working (a second `deliver` of the same ID during the first one's preflight): refused with `twin.refusal`.
export function acquireSlot(root: string, job: string, declared: number, live: (holder: SlotHolder) => boolean, preferred?: number, twin?: { busy: (holder: SlotHolder) => boolean; refusal: string }): number {
  const directory = join(root, "slots"), lock = join(directory, "claim");
  mkdirSync(directory, { recursive: true });
  const refusal = "Inny deliver właśnie przydziela slot środowiska w tym repo; ponów za chwilę.";
  try { writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }), { flag: "wx" }); } catch {
    // The claim names its owner: a dead owner on this host is taken over (one retry — the loser of that race gets the refusal); live, foreign-host and unreadable (including an empty pre-2026-11 claim) stay busy.
    const owner = holderAt<{ pid: number; host: string; at: number }>(lock);
    if (typeof owner !== "object" || owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || processAlive(owner.pid)) throw new Error(refusal);
    unlinkSync(lock);
    try { writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }), { flag: "wx" }); } catch { throw new Error(refusal); }
  }
  try {
    const busy: string[] = [];
    for (const slot of preferred === undefined ? Array.from({ length: declared }, (_, n) => n) : [preferred]) {
      const path = join(directory, String(slot)), holder = holderAt(path);
      if (holder === "unreadable") { busy.push(`slot ${slot}: plik posiadacza nieczytelny`); continue; }
      if (holder && holder.job === job && twin?.busy(holder)) throw new Error(twin.refusal);
      if (holder && holder.job !== job && live(holder)) { busy.push(`slot ${slot}: ${holder.job}`); continue; }
      writeFileSync(`${path}.tmp`, JSON.stringify({ job, pid: process.pid, host: hostname(), at: Date.now() }));
      renameSync(`${path}.tmp`, path);
      return slot;
    }
    if (preferred !== undefined) throw new Error(`Slot środowiska ${preferred} tego joba zajmuje job w toku (${busy.join(", ")}). Poczekaj, aż skończy, i ponów resume.`);
    throw new Error(`Brak wolnego slotu środowiska (lokalna baza, porty) w tym repo — w toku: ${busy.join(", ")}. Poczekaj, aż skończy` +
      (declared === 1 ? `, albo zadeklaruj sloty: {"slots": 2} w ${slotsFile} w HEAD, gdy setup, checki i podgląd biorą osobne środowisko z CAISSA_SLOT.` : "."));
  } finally { unlinkSync(lock); }
}

// Read without the claim lock: a hint for the king after a landing or `blocked`, never a claim. An unreadable holder is not a free slot.
export function freeSlots(root: string, declared: number, live: (holder: SlotHolder) => boolean): number {
  return Array.from({ length: declared }, (_, n) => holderAt(join(root, "slots", String(n)))).filter((holder) => holder !== "unreadable" && (!holder || !live(holder))).length;
}

// One heavy step (baseline or checks: lint alone took 2.4-4.4 GB on a 7-10 GB VM, T488) at a time on the machine, whatever the repo or slot.
// Same claim rules as the slot claim: a dead owner on this host is taken over, a live, foreign or unreadable one is waited for.
// The wait is bounded: a stuck holder (a hung check outlives its own limit, a stopped process) must not stall every job on the machine,
// so after CAISSA_HEAVY_WAIT_MS (default 60 min) the step runs without the lock and says so.
export async function withHeavyLock<T>(path: string, action: () => Promise<T>, waiting?: (owner: string) => void, pollMs = 1000, maxWaitMs = Number(process.env.CAISSA_HEAVY_WAIT_MS) || 3_600_000): Promise<T> {
  mkdirSync(dirname(path), { recursive: true });
  let told = false, owned = false;
  const started = Date.now();
  for (;;) {
    try { writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }), { flag: "wx" }); owned = true; break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = holderAt<{ pid: number; host: string }>(path);
      if (typeof owner === "object" && owner.host === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0 && !processAlive(owner.pid)) {
        try { unlinkSync(path); } catch { /* another waiter took it over first */ }
        continue;
      }
      // A crash between creating and writing the lock leaves it unreadable for good; after a minute nobody is still writing it.
      if (typeof owner !== "object") { try { if (Date.now() - statSync(path).mtimeMs > 60_000) { unlinkSync(path); continue; } } catch { continue; } }
      if (!told) { told = true; waiting?.(typeof owner === "object" ? `pid ${owner.pid}` : "nieczytelny zamek"); }
      if (Date.now() - started >= maxWaitMs) { waiting?.(`limit czekania ${Math.round(maxWaitMs / 60_000)} min minął, krok idzie bez zamka`); break; }
      await Bun.sleep(pollMs);
    }
  }
  try { return await action(); }
  finally { if (owned) try { unlinkSync(path); } catch { /* already gone */ } }
}

export function releaseSlot(root: string, slot: number, job: string): void {
  const path = join(root, "slots", String(slot)), holder = holderAt(path);
  if (typeof holder === "object" && holder.job === job) unlinkSync(path); // unreadable: ownership cannot be proven, the file stays.
}
