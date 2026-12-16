import { migrate, openDatabase } from "./src/db.ts";

export async function setup(databaseUrl = process.env.DATABASE_URL): Promise<void> {
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const db = openDatabase(databaseUrl);
  try {
    migrate(db);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    await setup();
    console.log("setup ok");
  } catch (error) {
    const message = error instanceof Error ? error.message : "setup failed";
    console.error(message === "DATABASE_URL is required" ? message : "setup failed");
    process.exit(1);
  }
}
