import { rmSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";
import { isolatedDatabaseUrl, requireDatabaseUrl } from "../src/env.ts";
import { setup } from "../setup.ts";

let dir: string | undefined;
try {
  const isolated = isolatedDatabaseUrl(requireDatabaseUrl(process.argv[2]));
  dir = isolated.dir;
  await setup(isolated.url);
  const db = openDatabase(isolated.url);
  const app = createApp(db);
  const createdRes = await app.fetch(new Request("http://zadania.test/zadania", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Smoke" }),
  }));
  if (createdRes.status !== 201) throw new Error("smoke post failed");
  const created = await createdRes.json() as { id: number; title: string };
  const patchedRes = await app.fetch(new Request(`http://zadania.test/zadania/${created.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  }));
  if (patchedRes.status !== 200) throw new Error("smoke patch failed");
  db.close();
  const reopenedDb = openDatabase(isolated.url);
  const reopened = createApp(reopenedDb);
  const gotRes = await reopened.fetch(new Request(`http://zadania.test/zadania/${created.id}`));
  const got = await gotRes.json() as { title: string; status: string };
  if (gotRes.status !== 200 || got.title !== "Smoke" || got.status !== "done") {
    throw new Error("smoke reopen failed");
  }
  reopenedDb.close();
  console.log("smoke ok");
} catch (error) {
  const message = error instanceof Error ? error.message : "smoke failed";
  console.error(message === "DATABASE_URL is required" ? message : "smoke failed");
  process.exitCode = 1;
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true });
}
