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
import {
  type ImportEntry,
  parseBookmarkFile,
  toBookmarkFile,
} from "../services/bookmarkFile";
import { scrapeMetadata } from "../services/metadata";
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

const ExportQuery = z.object({
  format: z.enum(["json", "html"]).default("json"),
});

export const IMPORT_PATH = "/api/bookmarks/import";
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB, the import route only
export const IMPORT_MAX_LINKS = 20_000;

// ---------- the JSON shape ----------

type Tag = { id: string; name: string };

export type BookmarkWithTags = {
  id: string;
  url: string;
  title: string;
  description: string | null; // M17: read from the page; null when unknown
  image_url: string | null; // absolute http(s); the server never fetches it
  favicon_url: string | null; // absolute http(s); the server never fetches it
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
    description: row.description,
    image_url: row.imageUrl,
    favicon_url: row.faviconUrl,
    is_archived: row.isArchived,
    created_at: row.createdAt.getTime(), // Date → number on purpose
    updated_at: row.updatedAt.getTime(),
    tags: rowTags,
  };
}

// Tags for many bookmarks in one query, grouped by bookmark id.
function loadTags(db: Db | Tx, ids: string[]): Map<string, Tag[]> {
  const byBookmark = new Map<string, Tag[]>();
  // Chunked: an export can hold more ids than SQLite takes in one query.
  for (let i = 0; i < ids.length; i += TAG_QUERY_CHUNK) {
    loadTagsChunk(db, ids.slice(i, i + TAG_QUERY_CHUNK), byBookmark);
  }
  return byBookmark;
}

const TAG_QUERY_CHUNK = 10_000;

function loadTagsChunk(
  db: Db | Tx,
  ids: string[],
  byBookmark: Map<string, Tag[]>,
): void {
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

// ---------- import ----------

const CHUNK = 500; // rows per INSERT, well under SQLite's variable limit

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

// Saves the new entries in one transaction and returns how many it saved.
// A URL already saved, or seen earlier in the same file, is skipped.
function importEntries(tx: Tx, userId: string, entries: ImportEntry[]): number {
  const seen = new Set(
    tx
      .select({ url: bookmarks.url })
      .from(bookmarks)
      .where(eq(bookmarks.userId, userId))
      .all()
      .map((r) => r.url),
  );
  const fresh: (ImportEntry & { id: string })[] = [];
  for (const e of entries) {
    if (seen.has(e.url)) continue;
    seen.add(e.url);
    fresh.push({ ...e, id: Bun.randomUUIDv7() });
  }
  if (fresh.length === 0) return 0;

  const now = new Date();
  for (const part of chunks(fresh)) {
    tx.insert(bookmarks)
      .values(
        part.map((e) => ({
          id: e.id,
          userId,
          url: e.url,
          title: e.title,
          createdAt: e.createdAt,
          updatedAt: now,
        })),
      )
      .run();
  }

  const names = [...new Set(fresh.flatMap((e) => e.tags))];
  const tagIds = new Map<string, string>();
  for (const part of chunks(names)) {
    tx.insert(tags)
      .values(part.map((name) => ({ userId, name })))
      .onConflictDoNothing()
      .run();
    for (const r of tx
      .select({ id: tags.id, name: tags.name })
      .from(tags)
      .where(and(eq(tags.userId, userId), inArray(tags.name, part)))
      .all()) {
      tagIds.set(r.name, r.id);
    }
  }
  const links = fresh.flatMap((e) =>
    e.tags.flatMap((name) => {
      const tagId = tagIds.get(name);
      return tagId ? [{ bookmarkId: e.id, tagId }] : [];
    }),
  );
  for (const part of chunks(links)) tx.insert(bookmarkTags).values(part).run();
  return fresh.length;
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
  deps: AppDeps & { scrapeLimit: RateLimiter; importLimit: RateLimiter },
) => {
  const { db, net, scrapeLimit, importLimit, scrapeTimeoutMs } = deps;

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

    // Every bookmark, archived ones too. Before /:id, which would match "export".
    .get("/export", validate("query", ExportQuery), async (c) => {
      const userId = c.get("userId");
      const rows = db
        .select()
        .from(bookmarks)
        .where(eq(bookmarks.userId, userId))
        .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
        .all();
      const tagMap = loadTags(
        db,
        rows.map((r) => r.id),
      );
      const items = rows.map((r) =>
        toBookmarkWithTags(r, tagMap.get(r.id) ?? []),
      );
      const headers = { "X-Content-Type-Options": "nosniff" };
      if (c.req.valid("query").format === "html") {
        return c.body(toBookmarkFile(items), 200, {
          ...headers,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": 'attachment; filename="bookmarks.html"',
        });
      }
      return c.json({ bookmarks: items }, 200, {
        ...headers,
        "Content-Disposition": 'attachment; filename="bookmarks.json"',
      });
    })

    // A browser's bookmark file as the raw body. Never fetches a page.
    .post("/import", async (c) => {
      const userId = c.get("userId");
      importLimit.hit(userId);
      const { entries, invalid } = parseBookmarkFile(await c.req.text());
      // Saving runs in one synchronous transaction, which blocks the server;
      // this keeps the worst case (10 new tags on every link) near 3 seconds.
      if (entries.length > IMPORT_MAX_LINKS) {
        throw new AppError(
          "validation_failed",
          `A file can hold at most ${IMPORT_MAX_LINKS} links; split it into smaller files`,
        );
      }
      const imported = db.transaction((tx) => importEntries(tx, userId, entries));
      return c.json(
        {
          imported,
          skipped_duplicates: entries.length - imported,
          invalid,
        },
        200,
      );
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

      // 2. Slow async work happens BEFORE the transaction. scrapeMetadata runs
      // the SSRF check right before fetching; a blocked URL gets the hostname.
      let title = body.title;
      let page = null;
      if (title === undefined) {
        scrapeLimit.hit(userId); // counts the DNS lookup too, blocked or not
        page = await scrapeMetadata(body.url, net, scrapeTimeoutMs);
        title = page?.title ?? parsed.hostname;
      }

      // 3. Synchronous transaction: no await inside (bun:sqlite is sync).
      const id = db.transaction((tx) => {
        const [row] = tx
          .insert(bookmarks)
          .values({
            userId,
            url: body.url,
            title,
            description: page?.description ?? null,
            imageUrl: page?.image_url ?? null,
            faviconUrl: page?.favicon_url ?? null,
          })
          .returning({ id: bookmarks.id })
          .all();
        if (!row)
          throw new AppError("internal_error", "Insert returned no row");
        linkTags(tx, userId, row.id, body.tags ?? []);
        return row.id;
      });

      return c.json({ bookmark: getOwned(db, userId, id) }, 201);
    })

    // Reads the saved page again (M17). The SSRF check runs inside
    // scrapeMetadata, at fetch time. A title the user typed is kept; only the
    // hostname fallback a failed fetch left is replaced.
    .post("/:id/refresh", validate("param", IdParam), async (c) => {
      const userId = c.get("userId");
      const id = c.req.valid("param").id;
      const saved = getOwned(db, userId, id); // 404 before it counts
      scrapeLimit.hit(userId);
      const page = await scrapeMetadata(saved.url, net, scrapeTimeoutMs);
      if (!page)
        throw new AppError("metadata_unavailable", "Could not read the page");

      const hostname = new URL(saved.url).hostname;
      const bookmark = db.transaction((tx) => {
        const updated = tx
          .update(bookmarks)
          .set({
            // Only when the title is still the fallback; compared in SQL so an
            // edit made during the fetch is not overwritten.
            title:
              page.title === null
                ? undefined
                : sql`CASE WHEN ${bookmarks.title} = ${hostname} THEN ${page.title} ELSE ${bookmarks.title} END`,
            description: page.description,
            imageUrl: page.image_url,
            faviconUrl: page.favicon_url,
            updatedAt: new Date(),
          })
          .where(and(eq(bookmarks.id, id), eq(bookmarks.userId, userId)))
          .returning({ id: bookmarks.id })
          .all();
        if (updated.length === 0)
          throw new AppError("not_found", "Bookmark not found");
        return getOwned(tx, userId, id);
      });
      return c.json({ bookmark }, 200);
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
