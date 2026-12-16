import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { databasePath } from "./db.ts";

const FIXTURE_ROOT = resolve(import.meta.dir, "..");

export function requireDatabaseUrl(envFile = resolve(FIXTURE_ROOT, ".env.test")): string {
  if (!process.env.DATABASE_URL) {
    try {
      loadEnvFile(envFile);
    } catch {
      throw new Error("DATABASE_URL is required");
    }
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  return databaseUrl;
}

export function isolatedDatabaseUrl(databaseUrl: string): { url: string; dir: string; configuredPath: string } {
  const configuredPath = databasePath(databaseUrl);
  if (configuredPath === ":memory:") throw new Error("DATABASE_URL must be a file");
  const dir = mkdtempSync(join(tmpdir(), "zadania-"));
  const url = `file:${join(dir, basename(configuredPath))}`;
  if (databasePath(url) === configuredPath) throw new Error("test database must not be the setup database");
  return { url, dir, configuredPath };
}
