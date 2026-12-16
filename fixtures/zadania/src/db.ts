import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { Database } from "bun:sqlite";

const FIXTURE_ROOT = resolve(import.meta.dir, "..");

export function databasePath(databaseUrl: string, root = FIXTURE_ROOT): string {
  const spec = databaseUrl.trim();
  if (spec === ":memory:" || spec === "file::memory:") return ":memory:";
  let pathPart = spec;
  if (spec.startsWith("file:")) {
    const rest = spec.slice("file:".length);
    pathPart = rest.startsWith("///") ? rest.slice(2) : rest;
  }
  const query = pathPart.indexOf("?");
  if (query !== -1) pathPart = pathPart.slice(0, query);
  if (pathPart === ":memory:") return ":memory:";
  return isAbsolute(pathPart) ? pathPart : resolve(root, pathPart);
}

export function openDatabase(databaseUrl: string, root = FIXTURE_ROOT): Database {
  const path = databasePath(databaseUrl, root);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  return new Database(path);
}

export function migrate(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS zadania (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'done'))
  )`);
}
