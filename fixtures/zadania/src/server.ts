import { createApp } from "./app.ts";
import { openDatabase } from "./db.ts";

export function start(databaseUrl = process.env.DATABASE_URL, port = Number(process.env.PORT ?? 3000)) {
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const db = openDatabase(databaseUrl);
  const app = createApp(db);
  return Bun.serve({ port, fetch: app.fetch });
}

if (import.meta.main) {
  const server = start();
  console.log(`listening ${server.port}`);
}
