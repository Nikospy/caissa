# zadania

A small HTTP app (Bun, Hono, `bun:sqlite`) used as a fixture for Caissa's environment cycle. ("zadania" is Polish for "tasks"; it is also the route name.)

## Environment

The template is `env.test.example` (it is not an `.env*` file). Secrets are never committed.

```sh
bun install
bun run setup
```

`bun run setup` creates `.env.test` from the template only when that file is missing, then runs `bun --env-file=.env.test setup.ts`. `DATABASE_URL=file:./data/zadania.sqlite` is relative to this directory, not to the cwd. Setup creates the database file and the `zadania` table and never prints env values.

When `.env.test` already exists:

```sh
bun --env-file=.env.test setup.ts
```

## Tests

```sh
bun test
bun --env-file=.env.test test
```

The `test` script is `bun --env-file=.env.test test`. The tests create a missing `.env.test` from `env.test.example` through `scripts/ensure-env.ts`, never overwriting an existing file, so running `bun run setup` first is not required. Plain `bun test` reads `.env.test` (`loadEnvFile`) when `DATABASE_URL` is unset. With no variable and no file, standalone setup and smoke still refuse to run. The tests take the base path from `DATABASE_URL`, then call `createApp(db).fetch` on a separate file with the same name in a temp directory. They never open the setup database. Adding a route to `createApp` (for example `GET /health`) needs no change to these tests.

HTTP smoke, with no listener:

```sh
bun --env-file=.env.test scripts/http-smoke.ts
```

## API

`createApp(db)` in `src/app.ts`.

- `POST /zadania` `{ "title": string }` returns 201 `{ id, title, status: "open" }`
- `GET /zadania` returns 200 and an array
- `GET /zadania/:id` returns 200 or 404 `{ "error" }`
- `PATCH /zadania/:id` `{ "title"?: string, "status"?: "open" | "done" }` returns 200, 400 or 404

`src/server.ts` listens only when run directly (`PORT`, default 3000).
