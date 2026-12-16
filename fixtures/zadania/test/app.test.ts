import "../scripts/ensure-env.ts";
import { expect, test } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app.ts";
import { databasePath, openDatabase } from "../src/db.ts";
import { isolatedDatabaseUrl, requireDatabaseUrl } from "../src/env.ts";
import { setup } from "../setup.ts";

const fixtureRoot = resolve(import.meta.dir, "..");

async function call(app: { fetch: typeof fetch }, path: string, init?: RequestInit) {
  const response = await app.fetch(new Request(`http://zadania.test${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  }));
  return { response, body: await response.json() };
}

function configuredStamp(path: string): number | null {
  return existsSync(path) ? statSync(path).mtimeMs : null;
}

test("post get and patch persist across reopen on an isolated DATABASE_URL file", async () => {
  const configured = requireDatabaseUrl();
  const isolated = isolatedDatabaseUrl(configured);
  const before = configuredStamp(isolated.configuredPath);
  try {
    await setup(isolated.url);
    const createdDb = openDatabase(isolated.url);
    const table = createdDb.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'zadania'").get();
    expect(table).toEqual({ name: "zadania" });
    const createdApp = createApp(createdDb);
    const created = await call(createdApp, "/zadania", {
      method: "POST",
      body: JSON.stringify({ title: "  Naprawić furtkę  " }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body).toEqual({ id: 1, title: "Naprawić furtkę", status: "open" });

    const patched = await call(createdApp, "/zadania/1", {
      method: "PATCH",
      body: JSON.stringify({ status: "done", title: "Furtka zamknięta" }),
    });
    expect(patched.response.status).toBe(200);
    expect(patched.body).toEqual({ id: 1, title: "Furtka zamknięta", status: "done" });
    createdDb.close();

    await setup(isolated.url);
    const reopenedDb = openDatabase(isolated.url);
    const reopened = createApp(reopenedDb);
    const got = await call(reopened, "/zadania/1");
    expect(got.response.status).toBe(200);
    expect(got.body).toEqual({ id: 1, title: "Furtka zamknięta", status: "done" });
    const list = await call(reopened, "/zadania");
    expect(list.response.status).toBe(200);
    expect(list.body).toEqual([got.body]);
    reopenedDb.close();
    expect(configuredStamp(isolated.configuredPath)).toBe(before);
  } finally {
    rmSync(isolated.dir, { recursive: true, force: true });
  }
});

test("rejects invalid writes and missing ids", async () => {
  const isolated = isolatedDatabaseUrl(requireDatabaseUrl());
  const before = configuredStamp(isolated.configuredPath);
  try {
    const db = openDatabase(isolated.url);
    const app = createApp(db);
    const missingTitle = await call(app, "/zadania", { method: "POST", body: JSON.stringify({ title: "  " }) });
    expect(missingTitle.response.status).toBe(400);
    const badJson = await call(app, "/zadania", { method: "POST", body: "{" });
    expect(badJson.response.status).toBe(400);
    const missing = await call(app, "/zadania/9");
    expect(missing.response.status).toBe(404);
    const created = await call(app, "/zadania", { method: "POST", body: JSON.stringify({ title: "Lista" }) });
    const badStatus = await call(app, `/zadania/${created.body.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "later" }),
    });
    expect(badStatus.response.status).toBe(400);
    const unchanged = await call(app, `/zadania/${created.body.id}`);
    expect(unchanged.body).toEqual({ id: created.body.id, title: "Lista", status: "open" });
    db.close();
    expect(configuredStamp(isolated.configuredPath)).toBe(before);
  } finally {
    rmSync(isolated.dir, { recursive: true, force: true });
  }
});

test("http smoke reads .env.test and does not touch the setup database", async () => {
  const configuredPath = databasePath(requireDatabaseUrl());
  const before = configuredStamp(configuredPath);
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const proc = Bun.spawn([process.execPath, "--env-file=.env.test", "scripts/http-smoke.ts"], {
    cwd: fixtureRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(code).toBe(0);
  expect(stdout).toBe("smoke ok\n");
  expect(stderr).toBe("");
  expect(configuredStamp(configuredPath)).toBe(before);
});

test("missing DATABASE_URL blocks setup and smoke", async () => {
  await expect(setup("")).rejects.toThrow("DATABASE_URL is required");
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    expect(() => requireDatabaseUrl("/no/such/zadania.env.test")).toThrow("DATABASE_URL is required");
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const isolated = isolatedDatabaseUrl(requireDatabaseUrl());
  try {
    const proc = Bun.spawn([process.execPath, resolve(fixtureRoot, "scripts/http-smoke.ts"), "/no/such/zadania.env.test"], {
      cwd: isolated.dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("DATABASE_URL is required");
  } finally {
    rmSync(isolated.dir, { recursive: true, force: true });
  }
});
