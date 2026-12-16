import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FailureRecord = {
  stage: string;
  message: string;
  stack?: string;
  signal?: string;
  at: string;
  token?: string;
  attempt?: number;
};

let notedDirectory: string | undefined;
let notedStage = "cli";

export function noteDirectory(directory: string) {
  notedDirectory = directory;
}

export function currentDirectory(): string | undefined {
  return notedDirectory;
}

export function noteStage(stage: string) {
  notedStage = stage;
}

export function currentStage(): string {
  return notedStage;
}


export function recordFailure(directory: string, error: unknown, stage: string, signal?: string): void {
  if (!directory || !existsSync(directory)) return;
  if (signal) {
    // A job started from a proposal keeps its finished consultation beside run.json; only a state without run.json is a consultation signal.
    if (existsSync(join(directory, "run.json"))) {
      try {
        const run = JSON.parse(readFileSync(join(directory, "run.json"), "utf8")) as { phase?: string } | null;
        if (run?.phase === "complete") return;
      } catch { /* unreadable delivery state */ }
    } else try {
      const run = JSON.parse(readFileSync(join(directory, "deliberation.json"), "utf8")) as { phase?: string; packetDigest?: string } | null;
      if ((run?.phase === "needs-decision" || run?.phase === "awaiting-go") && run.packetDigest) return;
    } catch { /* no consultation state */ }
  }
  let token: string | undefined;
  let attempt: number | undefined;
  for (const name of ["run.json", "deliberation.json"]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, name), "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      if ("token" in parsed && typeof parsed.token === "string") token = parsed.token;
      if ("attempt" in parsed && typeof parsed.attempt === "number") attempt = parsed.attempt;
      else if (attempt === undefined && "revision" in parsed && typeof parsed.revision === "number") attempt = parsed.revision;
      if ((stage === "_run" || stage === "resume") && "phase" in parsed && typeof parsed.phase === "string") stage = parsed.phase;
      if (token || attempt !== undefined) break;
    } catch { /* unreadable state does not invent an identity */ }
  }
  const existing = readFailure(directory);
  if (existing && existing.token === token) return;
  const message = error instanceof Error ? error.cause === undefined || (error.cause instanceof Error ? error.message.includes(error.cause.message) : error.message.includes(String(error.cause))) ? error.message : `${error.message} (cause: ${error.cause instanceof Error ? error.cause.message : String(error.cause)})` : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  const record: FailureRecord = {
    stage, message, at: new Date().toISOString(),
    ...(stack ? { stack } : {}),
    ...(signal ? { signal } : {}),
    ...(token ? { token } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
  };
  const path = join(directory, "failure.json");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
    renameSync(temporary, path);
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* preserve the original exception */ }
  }
}

export function readFailure(directory: string): FailureRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, "failure.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || !("stage" in parsed) || !("message" in parsed) || !("at" in parsed)) return undefined;
    if (typeof parsed.stage !== "string" || typeof parsed.message !== "string" || typeof parsed.at !== "string") return undefined;
    return parsed as FailureRecord;
  } catch {
    return undefined;
  }
}

