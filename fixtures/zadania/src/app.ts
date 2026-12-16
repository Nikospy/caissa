import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Context } from "hono";
import { migrate } from "./db.ts";

export type TaskStatus = "open" | "done";

export type Task = {
  id: number;
  title: string;
  status: TaskStatus;
};

type TaskRow = {
  id: number;
  title: string;
  status: string;
};

function taskFrom(row: TaskRow): Task {
  return { id: Number(row.id), title: row.title, status: row.status as TaskStatus };
}

function readTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.trim();
  return title.length > 0 ? title : null;
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body = await c.req.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function createApp(db: Database): Hono {
  migrate(db);
  const app = new Hono();
  const byId = db.query("SELECT id, title, status FROM zadania WHERE id = ?");
  const insert = db.query("INSERT INTO zadania (title, status) VALUES (?, 'open') RETURNING id, title, status");
  const update = db.query("UPDATE zadania SET title = ?, status = ? WHERE id = ? RETURNING id, title, status");

  app.get("/zadania", (c) => {
    const rows = db.query("SELECT id, title, status FROM zadania ORDER BY id").all() as TaskRow[];
    return c.json(rows.map(taskFrom));
  });

  app.post("/zadania", async (c) => {
    const body = await readJson(c);
    const title = body ? readTitle(body.title) : null;
    if (!title) return c.json({ error: "title is required" }, 400);
    return c.json(taskFrom(insert.get(title) as TaskRow), 201);
  });

  app.get("/zadania/:id", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id)) return c.json({ error: "not found" }, 404);
    const row = byId.get(id) as TaskRow | null;
    if (!row) return c.json({ error: "not found" }, 404);
    return c.json(taskFrom(row));
  });

  app.patch("/zadania/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id)) return c.json({ error: "not found" }, 404);
    const existing = byId.get(id) as TaskRow | null;
    if (!existing) return c.json({ error: "not found" }, 404);
    const body = await readJson(c);
    if (!body || (!Object.hasOwn(body, "title") && !Object.hasOwn(body, "status"))) {
      return c.json({ error: "title or status is required" }, 400);
    }
    let title = existing.title;
    let status = existing.status;
    if (Object.hasOwn(body, "title")) {
      const next = readTitle(body.title);
      if (!next) return c.json({ error: "title is required" }, 400);
      title = next;
    }
    if (Object.hasOwn(body, "status")) {
      if (body.status !== "open" && body.status !== "done") {
        return c.json({ error: "status must be open or done" }, 400);
      }
      status = body.status;
    }
    return c.json(taskFrom(update.get(title, status, id) as TaskRow));
  });

  return app;
}
