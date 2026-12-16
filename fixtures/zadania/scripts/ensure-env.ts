import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const envFile = resolve(root, ".env.test");
const example = resolve(root, "env.test.example");

if (!existsSync(envFile)) {
  if (!existsSync(example)) {
    console.error("env.test.example is missing");
    process.exit(1);
  }
  await Bun.write(envFile, await Bun.file(example).text());
}
