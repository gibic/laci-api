import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Db, Tx } from "../db";
import { bookmarks, bookmarkTags, tags } from "../db/schema";
import { AppError } from "../errors";
import { requireAuth } from "../middleware/auth";
import type { RateLimiter } from "../middleware/rateLimit";
import { validate } from "../middleware/validator";
import { scrapeTitle } from "../services/metadata";
import { normalizeTag, normalizeUrl } from "../services/normalize";
import type { AppDeps, AppEnv } from "../types";

// ---------- input schemas ----------

const TagList = z
  .array(z.string().transform(normalizeTag).pipe(z.string().min(1).max(32)))
  .max(10)
  .transform((names) => [...new Set(names)]); // " News " and "news" are one tag

const CreateBookmark = z.object({
  url: z
    .url({ protocol: /^https?$/ })
    .transform(normalizeUrl)
    .pipe(z.string().max(2048)), // after href: percent-encoding can make the URL longer
  title: z.string().trim().min(1).max(300).optional(),
  tags: TagList.optional(),
});

const PatchBookmark = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    is_archived: z.boolean().optional(),
    tags: TagList.optional(),
  })
  .refine(
    (b) =>
      b.title !== undefined ||
      b.is_archived !== undefined ||
      b.tags !== undefined,
    { message: "Send at least one field" },
  );

const ListQuery = z.object({
  q: z.string().min(1).max(200).optional(),
  tag: z.string().transform(normalizeTag).optional(),
  archived: z.enum(["true", "false"]).default("false"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().optional(),
});

const IdParam = z.object({ id: z.string().min(1) });

// ---------- the JSON shape ----------

type Tag = { id: string; name: string };

export type BookmarkWithTags = {
  id: string;
  url: string;
  title: string;
  is_archived: boolean;
  created_at: number; // Unix ms
  updated_at: number; // Unix ms
  tags: Tag[]; // sorted by name
};

type BookmarkRow = typeof bookmarks.$inferSelect;

function toBookmarkWithTags(
  row: BookmarkRow,
  rowTags: Tag[],
): BookmarkWithTags {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    is_archived: row.isArchived,
    created_at: row.createdAt.getTime(), // Date → number on purpose
    updated_at: row.updatedAt.getTime(),
    tags: rowTags,
  };
}

// Tags for many bookmarks in one query, grouped by bookmark id.
function loadTags(db: Db | Tx, ids: string[]): Map<string, Tag[]> {
  const byBookmark = new Map<string, Tag[]>();
  if (ids.length === 0) return byBookmark;
  const rows = db
    .select({
      bookmarkId: bookmarkTags.bookmarkId,
      id: tags.id,
      name: tags.name,
    })
    .from(bookmarkTags)
    .innerJoin(tags, eq(tags.id, bookmarkTags.tagId))
    .where(inArray(bookmarkTags.bookmarkId, ids))
    .orderBy(asc(tags.name))
    .all();
  for (const r of rows) {
    const list = byBookmark.get(r.bookmarkId) ?? [];
    list.push({ id: r.id, name: r.name });
    byBookmark.set(r.bookmarkId, list);
  }
  return byBookmark;
}

function getOwned(db: Db | Tx, userId: string, id: string): BookmarkWithTags {
  const row = db
    .select()
    .from(bookmarks)
    .where(and(eq(bookmarks.id, id), eq(bookmarks.userId, userId)))
    .get();
  if (!row) throw new AppError("not_found", "Bookmark not found");
  return toBookmarkWithTags(row, loadTags(db, [row.id]).get(row.id) ?? []);
}

// ---------- tags inside a transaction ----------

function linkTags(
  tx: Tx,
  userId: string,
  bookmarkId: string,
  names: string[],
): void {
  if (names.length === 0) return;
  tx.insert(tags)
    .values(names.map((name) => ({ userId, name })))
    .onConflictDoNothing()
    .run();
  const rows = tx
    .select({ id: tags.id })
    .from(tags)
    .where(and(eq(tags.userId, userId), inArray(tags.name, names)))
    .all();
  tx.insert(bookmarkTags)
    .values(rows.map((r) => ({ bookmarkId, tagId: r.id })))
    .run();
}

// A tag with no bookmarks left is deleted in the same transaction.
function deleteOrphanTags(tx: Tx, userId: string): void {
  tx.delete(tags)
    .where(
      and(
        eq(tags.userId, userId),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(bookmarkTags)
            .where(eq(bookmarkTags.tagId, tags.id)),
        ),
      ),
    )
    .run();
}

// ---------- search and pagination helpers ----------

// % and _ are LIKE wildcards; \ is our escape character.
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (ch) => `\\${ch}`);

// Cursor = base64url of "createdAtMs:id" of the last item on the page.
const encodeCursor = (b: BookmarkWithTags) =>
  Buffer.from(`${b.created_at}:${b.id}`).toString("base64url");

function decodeCursor(cursor: string): { createdAt: number; id: string } {
  const text = Buffer.from(cursor, "base64url").toString();
  const sep = text.indexOf(":");
  const createdAt = Number(text.slice(0, sep));
  const id = text.slice(sep + 1);
  if (sep < 1 || !Number.isSafeInteger(createdAt) || id === "") {
    throw new AppError("validation_failed", "Invalid cursor");
  }
  return { createdAt, id };
}

// ---------- routes ----------

export const bookmarkRoutes = (
  deps: AppDeps & { scrapeLimit: RateLimiter },
) => {
  const { db, net, scrapeLimit, scrapeTimeoutMs } = deps;

  return new Hono<AppEnv>()
    .use(requireAuth(deps)) // every route below needs a token

    .get("/", validate("query", ListQuery), async (c) => {
      const query = c.req.valid("query");
      const conditions: SQL[] = [
        eq(bookmarks.userId, c.get("userId")),
        eq(bookmarks.isArchived, query.archived === "true"),
      ];
      if (query.q) {
        const pattern = `%${escapeLike(query.q)}%`;
        const match = or(
          sql`${bookmarks.title} LIKE ${pattern} ESCAPE '\\'`,
          sql`${bookmarks.url} LIKE ${pattern} ESCAPE '\\'`,
        );
        if (match) conditions.push(match);
      }
      if (query.tag) {
        conditions.push(
          exists(
            db
              .select({ one: sql`1` })
              .from(bookmarkTags)
              .innerJoin(tags, eq(tags.id, bookmarkTags.tagId))
              .where(
                and(
                  eq(bookmarkTags.bookmarkId, bookmarks.id),
                  eq(tags.name, query.tag),
                ),
              ),
          ),
        );
      }
      if (query.cursor) {
        const after = decodeCursor(query.cursor);
        conditions.push(
          sql`(${bookmarks.createdAt}, ${bookmarks.id}) < (${after.createdAt}, ${after.id})`,
        );
      }

      const rows = await db
        .select()
        .from(bookmarks)
        .where(and(...conditions))
        .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
        .limit(query.limit + 1); // one extra row tells us if there is a next page

      const page = rows.slice(0, query.limit);
      const tagMap = loadTags(
        db,
        page.map((r) => r.id),
      );
      const items = page.map((r) =>
        toBookmarkWithTags(r, tagMap.get(r.id) ?? []),
      );
      const last = items.at(-1);
      const next_cursor =
        rows.length > query.limit && last ? encodeCursor(last) : null;
      return c.json({ items, next_cursor }, 200);
    })

    .get("/:id", validate("param", IdParam), async (c) => {
      const bookmark = getOwned(db, c.get("userId"), c.req.valid("param").id);
      return c.json({ bookmark }, 200);
    })

    .post("/", validate("json", CreateBookmark), async (c) => {
      const body = c.req.valid("json");
      const userId = c.get("userId");

      // 0. A saved URL fails fast, before DNS and the page fetch. The unique index still guards races.
      const saved = db
        .select({ id: bookmarks.id })
        .from(bookmarks)
        .where(and(eq(bookmarks.userId, userId), eq(bookmarks.url, body.url)))
        .get();
      if (saved) throw new AppError("bookmark_exists", "Bookmark already saved");

      // 1. A password in a stored URL would show in every list, so refuse it.
      // No DNS here: a private or unresolvable URL is saved, just never fetched.
      const parsed = new URL(body.url);
      if (parsed.username || parsed.password) {
        throw new AppError("url_not_allowed", "URL not allowed");
      }

      // 2. Slow async work happens BEFORE the transaction. scrapeTitle runs
      // the SSRF check right before fetching; a blocked URL gets the hostname.
      let title = body.title;
      if (title === undefined) {
        scrapeLimit.hit(userId); // counts the DNS lookup too, blocked or not
        title =
          (await scrapeTitle(body.url, net, scrapeTimeoutMs)) ??
          parsed.hostname;
      }

      // 3. Synchronous transaction: no await inside (bun:sqlite is sync).
      const id = db.transaction((tx) => {
        const [row] = tx
          .insert(bookmarks)
          .values({ userId, url: body.url, title })
          .returning({ id: bookmarks.id })
          .all();
        if (!row)
          throw new AppError("internal_error", "Insert returned no row");
        linkTags(tx, userId, row.id, body.tags ?? []);
        return row.id;
      });

      return c.json({ bookmark: getOwned(db, userId, id) }, 201);
    })

    .patch(
      "/:id",
      validate("param", IdParam),
      validate("json", PatchBookmark),
      async (c) => {
        const body = c.req.valid("json");
        const userId = c.get("userId");
        const id = c.req.valid("param").id;

        const bookmark = db.transaction((tx) => {
          const updated = tx
            .update(bookmarks)
            .set({
              title: body.title, // undefined → column left unchanged
              isArchived: body.is_archived,
              updatedAt: new Date(),
            })
            .where(and(eq(bookmarks.id, id), eq(bookmarks.userId, userId)))
            .returning({ id: bookmarks.id })
            .all();
          if (updated.length === 0)
            throw new AppError("not_found", "Bookmark not found");

          if (body.tags !== undefined) {
            // tags replaces the whole set; [] removes every tag
            tx.delete(bookmarkTags)
              .where(eq(bookmarkTags.bookmarkId, id))
              .run();
            linkTags(tx, userId, id, body.tags);
            deleteOrphanTags(tx, userId);
          }
          return getOwned(tx, userId, id);
        });
        return c.json({ bookmark }, 200);
      },
    )

    .delete("/:id", validate("param", IdParam), async (c) => {
      const userId = c.get("userId");
      const id = c.req.valid("param").id;
      db.transaction((tx) => {
        const deleted = tx
          .delete(bookmarks)
          .where(and(eq(bookmarks.id, id), eq(bookmarks.userId, userId)))
          .returning({ id: bookmarks.id })
          .all();
        if (deleted.length === 0)
          throw new AppError("not_found", "Bookmark not found");
        deleteOrphanTags(tx, userId); // its links went with it (ON DELETE CASCADE)
      });
      return c.body(null, 204);
    });
};
