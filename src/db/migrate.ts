import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import type { Db } from "./index";
import { createDb } from "./index";
import { bookmarks } from "./schema";
import { normalizeUrl } from "../services/normalize";
import { DEFAULT_DB_PATH } from "../env";

// Rows saved before URLs were normalized can hold "HTTPS://Example.com:443/a".
// Rewrite them with normalizeUrl. When that makes two of one user's rows
// equal, keep the older one: move the tags over, then delete the newer one.
export function normalizeStoredUrls(db: Db): number {
  return db.transaction((tx) => {
    let changed = 0;
    const rows = tx.select().from(bookmarks).orderBy(bookmarks.createdAt).all();
    const seen = new Map<string, string>(); // "userId url" → kept bookmark id
    // Rewrites wait until every duplicate is gone: a newer row may still hold the clean URL.
    const updates: { id: string; url: string }[] = [];
    for (const row of rows) {
      let url: string;
      try {
        url = normalizeUrl(row.url);
      } catch {
        continue; // not a URL at all: leave it for a human to look at
      }
      const key = `${row.userId} ${url}`;
      const keptId = seen.get(key);
      if (keptId) {
        tx.run(
          sql`INSERT OR IGNORE INTO bookmark_tags (bookmark_id, tag_id)
              SELECT ${keptId}, tag_id FROM bookmark_tags WHERE bookmark_id = ${row.id}`,
        );
        tx.delete(bookmarks).where(eq(bookmarks.id, row.id)).run();
        changed++;
        continue;
      }
      seen.set(key, row.id);
      if (url !== row.url) updates.push({ id: row.id, url });
    }
    for (const { id, url } of updates) {
      tx.update(bookmarks).set({ url }).where(eq(bookmarks.id, id)).run();
    }
    return changed + updates.length;
  });
}

if (import.meta.main) {
  const path = process.env.DATABASE_URL ?? DEFAULT_DB_PATH;

  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = createDb(path);
  migrate(db, { migrationsFolder: "./drizzle" });
  const fixed = normalizeStoredUrls(db);
  console.log(
    `Migrations applied to ${path} (${fixed} stored URLs normalized)`,
  );
  db.$client.close();
}
