import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { killProcess } from "./recovery.ts";

// Q18: the controller's temporary directories (caissa-check, -baseline, -preview, -index, -merge) were removed only in `finally`, which the
// signal handler's and uncaughtException's process.exit skips: the package tests left 5 per run in TMPDIR, and Ctrl-C or stop left them for the player.
// Process exit removes what this process created and did not remove or hand over itself.
const owned = new Set<string>();
export function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  owned.add(path);
  return path;
}
export function removeTemporary(path: string) {
  owned.delete(path);
  rmSync(path, { recursive: true, force: true });
}
// `caissa preview` hands its screenshots to the player.
export function keepTemporary(path: string) {
  owned.delete(path);
}
// Only <temp>/evidence, not recursive: home/ and tmp/ are the check's HOME and TMPDIR, i.e. the player's data with journals of their own tests.
function journals(path: string): string[] {
  const evidence = join(path, "evidence");
  return existsSync(evidence) ? readdirSync(evidence).filter((name) => name.endsWith(".process.json")).map((name) => join(evidence, name)) : [];
}
// The baseline check and the preview run in detached groups journaled here, and deliver/preview never call stopJob: groups first, then directories,
// or an orphan loses its only PID record and may recreate tmp/. A throw in an exit listener changes the exit code and skips the rest, so each step catches.
function removeOwnedTemporaries() {
  for (const path of owned) {
    try {
      for (const journal of journals(path)) {
        const state = JSON.parse(readFileSync(journal, "utf8")) as { host?: string; pid?: number; start?: string; stopped?: boolean };
        if (state.host === hostname() && !state.stopped && state.pid) killProcess(state.pid, "SIGKILL", true, state.start);
      }
    } catch (error) { console.error(`nie zatrzymano grup z ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  for (const path of owned) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { console.error(`nie usunięto ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  owned.clear();
}
process.on("exit", removeOwnedTemporaries);
