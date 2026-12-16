import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const launcher = join(dirname(fileURLToPath(import.meta.url)), "caissa.ts");
export const roles = resolve(dirname(launcher), "../references");
// Short "caissa" only when PATH resolves to this very launcher (bun link); otherwise the full path.
export function entry(): string {
  const found = Bun.which("caissa", { PATH: process.env.PATH ?? "" });
  try { if (found && realpathSync(found) === realpathSync(launcher)) return "caissa"; } catch { /* broken link: full path */ }
  return `bun ${JSON.stringify(launcher)}`;
}
export function caissaHome(): string {
  return resolve(process.env.CAISSA_HOME || join(process.env.HOME || homedir(), ".caissa"));
}
export const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
export const portable = (path: string) => path.normalize("NFC").toLowerCase();
export function isSecretEnvPath(path: string): boolean {
  const name = portable(path.split("/").pop() ?? path);
  if (!name.startsWith(".env") || name === ".envrc") return false;
  return !/\.(?:example|sample|template)$/.test(name);
}
export function covers(root: string, path: string): boolean {
  const owner = portable(root), candidate = portable(path);
  return owner === candidate || candidate.startsWith(owner + "/");
}
// A capabilities.tsv pattern is a glob (* within a segment, ** across) or a path prefix.
export function capabilityMatches(pattern: string, path: string): boolean {
  if (!pattern.includes("*")) return covers(pattern.replace(/\/$/, ""), path);
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*")}$`).test(path);
}

export const defaultTimeouts = { agentMs: 3_000_000, checkMs: 2_700_000, siblingMs: 600_000 };
export type Timeouts = Partial<typeof defaultTimeouts>;
export function timeoutMs(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error("Timeout must be a positive integer in milliseconds, at most 2147483647.");
  return value;
}
export function validateTimeouts(value: unknown): Timeouts | undefined {
  if (value === undefined) return;
  if (!object(value) || Object.keys(value).some((key) => !Object.hasOwn(defaultTimeouts, key))) throw new Error("Unknown stage timeout; use agentMs, checkMs or siblingMs.");
  for (const key of Object.keys(defaultTimeouts) as (keyof Timeouts)[]) timeoutMs(value[key], defaultTimeouts[key]);
  return value as Timeouts;
}

export function saveJSON(path: string, value: { updatedAt: string }) {
  value.updatedAt = new Date().toISOString();
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

// Synchronous read/merge/write: no await between ownership check and atomic replacement.
export function blockState<T extends { token: string; phase: string; updatedAt: string; problem?: string; verdict?: string }>(path: string, token: string, error: unknown): T {
  const current = JSON.parse(readFileSync(path, "utf8")) as T;
  if (current.token !== token) return current;
  current.phase = "blocked";
  current.problem = error instanceof Error ? error.message : String(error);
  delete current.verdict;
  saveJSON(path, current);
  return current;
}

