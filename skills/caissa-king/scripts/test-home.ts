import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const root = mkdtempSync(join(tmpdir(), "caissa-test-home-"));
const configured = process.env.CAISSA_HOME ? resolve(process.env.CAISSA_HOME) : "";
const realHome = resolve(join(homedir(), ".caissa"));
// Preserve an inherited isolated base, never the player's ~/.caissa.
if (!configured || configured === realHome || configured.startsWith(realHome + sep)) {
  process.env.CAISSA_HOME = join(root, ".caissa");
}
// Controllers a test leaves behind may still hold the machine-wide heavy lock; a short bound keeps later tests from waiting on them.
process.env.CAISSA_HEAVY_WAIT_MS ??= "2000";
process.env.HOME = join(root, "home");
mkdirSync(process.env.HOME, { recursive: true });
// Fixture Git needs an identity: Linux without a domain in the hostname does not guess one. The controller still commits as Caissa (-c user.* beats global config).
writeFileSync(join(process.env.HOME, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.invalid\n");
mkdirSync(process.env.CAISSA_HOME!, { recursive: true });
// A controller running these tests may itself be a worker with command-scoped Git guards.
// Fixtures own their Git configuration; do not inherit the outer job's restrictions.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete process.env[key];
}
// A controller running these tests may itself be an omp worker with report buttons: CAISSA_REPORT_OUTCOME_PATH
// leaks into test processes and makes the report-button tests see the outer job's file (testy-z-obserwacji, 2026-11-01).
delete process.env.CAISSA_REPORT_OUTCOME_PATH;
// Loop agents run tests in Herdr app terminals with a live hc in PATH: a test that restores the developer's env
// must not see an app context or reach the real core.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("HC_")) delete process.env[key];
}

const finishTestHome = () => rmSync(root, { recursive: true, force: true });
try {
  afterAll(finishTestHome);
} catch {
  // Standalone git-workers --smoke uses the normal process lifecycle.
  process.on("exit", finishTestHome);
}
