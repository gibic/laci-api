import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createDb } from "./index";

if (import.meta.main) {
  const path = process.env.DATABASE_URL ?? "./data/laci.db";

  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = createDb(path);
  migrate(db, { migrationsFolder: "./drizzle" });
  console.log(`Migration applied to ${path}`);
  db.$client.close();
}
