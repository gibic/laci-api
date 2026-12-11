import { asc, count, eq } from "drizzle-orm";
import { Hono } from "hono";
import { bookmarkTags, tags } from "../db/schema";
import { requireAuth } from "../middleware/auth";
import type { AppDeps, AppEnv } from "../types";

export const tagRoutes = (deps: AppDeps) =>
  new Hono<AppEnv>().get("/", requireAuth(deps.jwtSecret), async (c) => {
    const rows = await deps.db
      .select({
        id: tags.id,
        name: tags.name,
        count: count(bookmarkTags.bookmarkId),
      })
      .from(tags)
      .leftJoin(bookmarkTags, eq(bookmarkTags.tagId, tags.id))
      .where(eq(tags.userId, c.get("userId")))
      .groupBy(tags.id)
      .orderBy(asc(tags.name));
    return c.json({ tags: rows }, 200);
  });
