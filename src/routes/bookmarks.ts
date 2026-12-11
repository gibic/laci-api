import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { bookmarks } from "../db/schema";
import { AppError } from "../errors";
import { requireAuth } from "../middleware/auth";
import { validate } from "../middleware/validator";
import type { AppDeps, AppEnv } from "../types";

const CreateBookmark = z.object({
  url: z.url({ protocol: /^https?$/ }).max(2048),
  title: z.string().trim().min(1).max(300),
});

export const bookmarkRoutes = ({ db, jwtSecret }: AppDeps) =>
  new Hono<AppEnv>()
    .use(requireAuth(jwtSecret)) // every route below needs a token

    .get("/", async (c) => {
      const items = await db
        .select()
        .from(bookmarks)
        .where(eq(bookmarks.userId, c.get("userId")))
        .orderBy(desc(bookmarks.createdAt));
      return c.json({ items }, 200);
    })

    .get("/:id", async (c) => {
      const [bookmark] = await db
        .select()
        .from(bookmarks)
        .where(
          and(
            eq(bookmarks.id, c.req.param("id")),
            eq(bookmarks.userId, c.get("userId")),
          ),
        );
      if (!bookmark) throw new AppError("not_found", "Bookmark not found");
      return c.json({ bookmark }, 200);
    })

    .post("/", validate("json", CreateBookmark), async (c) => {
      const body = c.req.valid("json");
      const [bookmark] = await db
        .insert(bookmarks)
        .values({ userId: c.get("userId"), url: body.url, title: body.title })
        .returning();
      return c.json({ bookmark }, 201);
    })

    .delete("/:id", async (c) => {
      const deleted = await db
        .delete(bookmarks)
        .where(
          and(
            eq(bookmarks.id, c.req.param("id")),
            eq(bookmarks.userId, c.get("userId")),
          ),
        )
        .returning({ id: bookmarks.id });
      if (deleted.length === 0)
        throw new AppError("not_found", "Bookmark not found");
      return c.body(null, 204);
    });
