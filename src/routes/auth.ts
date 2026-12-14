import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db";
import { users } from "../db/schema";
import { AppError } from "../errors";
import { requireAuth } from "../middleware/auth";
import type { RateLimiter } from "../middleware/rateLimit";
import { validate } from "../middleware/validator";
import { normalizeEmail } from "../services/normalize";
import { sign } from "hono/jwt";
import { and, eq, sql } from "drizzle-orm";
import type { AppEnv } from "../types";

const RegisterBody = z.object({
  email: z.email().max(254),
  password: z.string().min(8).max(128),
});

const LoginBody = z.object({
  email: z.string().max(254),
  password: z.string().max(128),
});

const ChangePasswordBody = z.object({
  current_password: z.string().max(128),
  new_password: z.string().min(8).max(128),
});

const DeleteAccountBody = z.object({
  password: z.string().max(128),
});

const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

const DUMMY_HASH = await Bun.password.hash("not-a-real-password", {
  algorithm: "argon2id",
});

async function signToken(
  user: { id: string; tokenVersion: number },
  secret: string,
): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return sign(
    { sub: user.id, ver: user.tokenVersion, iat, exp: iat + TOKEN_TTL_SECONDS },
    secret,
    "HS256",
  );
}

export function authRoutes(deps: {
  db: Db;
  jwtSecret: string;
  passwordLimit: RateLimiter;
}) {
  // Counts the attempt before checking, so right and wrong guesses both count.
  async function checkPassword(userId: string, password: string) {
    deps.passwordLimit.hit(userId);
    const user = deps.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    const ok = await Bun.password.verify(
      password,
      user?.passwordHash ?? DUMMY_HASH,
    );
    if (!user || !ok) throw new AppError("unauthorized", "Invalid password");
  }

  // Writes are guarded on the version the request's token carried, so a
  // request racing a version bump fails instead of landing.
  const sameVersion = (userId: string, version: number) =>
    and(eq(users.id, userId), eq(users.tokenVersion, version));

  return new Hono<AppEnv>()
    .post("/register", validate("json", RegisterBody), async (c) => {
      const body = c.req.valid("json");
      const email = normalizeEmail(body.email);
      const passwordHash = await Bun.password.hash(body.password, {
        algorithm: "argon2id",
      });

      const [user] = await deps.db
        .insert(users)
        .values({ email, passwordHash })
        .returning({
          id: users.id,
          email: users.email,
          tokenVersion: users.tokenVersion,
        });

      if (!user) throw new AppError("internal_error", "Insert returned no row");
      const token = await signToken(user, deps.jwtSecret);
      return c.json({ user: { id: user.id, email: user.email }, token }, 201);
    })

    .post("/login", validate("json", LoginBody), async (c) => {
      const body = c.req.valid("json");
      const email = normalizeEmail(body.email);

      const user = await deps.db.query.users.findFirst({
        where: eq(users.email, email),
      });

      const ok = await Bun.password.verify(
        body.password,
        user?.passwordHash ?? DUMMY_HASH,
      );

      if (!user || !ok)
        throw new AppError("unauthorized", "Invalid email or password");

      const token = await signToken(user, deps.jwtSecret);
      return c.json({ user: { id: user.id, email: user.email }, token }, 200);
    })

    .get("/me", requireAuth(deps), async (c) => {
      const user = await deps.db.query.users.findFirst({
        where: eq(users.id, c.get("userId")),
        columns: { id: true, email: true, createdAt: true }, // never passwordHash
      });
      if (!user) throw new AppError("unauthorized", "Unauthorized");
      return c.json(
        {
          id: user.id,
          email: user.email,
          created_at: user.createdAt.getTime(),
        },
        200,
      );
    })

    .post(
      "/password",
      requireAuth(deps),
      validate("json", ChangePasswordBody),
      async (c) => {
        const body = c.req.valid("json");
        const userId = c.get("userId");
        await checkPassword(userId, body.current_password);
        const passwordHash = await Bun.password.hash(body.new_password, {
          algorithm: "argon2id",
        });

        const user = deps.db.transaction((tx) =>
          tx
            .update(users)
            .set({ passwordHash, tokenVersion: sql`${users.tokenVersion} + 1` })
            .where(sameVersion(userId, c.get("tokenVersion")))
            .returning({ id: users.id, tokenVersion: users.tokenVersion })
            .get(),
        );
        if (!user) throw new AppError("unauthorized", "Unauthorized");

        const token = await signToken(user, deps.jwtSecret);
        return c.json({ token }, 200);
      },
    )

    .post("/logout-all", requireAuth(deps), (c) => {
      const bumped = deps.db
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
        .where(sameVersion(c.get("userId"), c.get("tokenVersion")))
        .returning({ id: users.id })
        .get();
      if (!bumped) throw new AppError("unauthorized", "Unauthorized");
      return c.body(null, 204);
    })

    .delete(
      "/me",
      requireAuth(deps),
      validate("json", DeleteAccountBody),
      async (c) => {
        const userId = c.get("userId");
        await checkPassword(userId, c.req.valid("json").password);
        // Foreign keys cascade to bookmarks, tags and their links.
        const deleted = deps.db
          .delete(users)
          .where(sameVersion(userId, c.get("tokenVersion")))
          .returning({ id: users.id })
          .get();
        if (!deleted) throw new AppError("unauthorized", "Unauthorized");
        return c.body(null, 204);
      },
    );
}
