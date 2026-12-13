import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db";
import { users } from "../db/schema";
import { AppError } from "../errors";
import { requireAuth } from "../middleware/auth";
import { validate } from "../middleware/validator";
import { normalizeEmail } from "../services/normalize";
import { sign } from "hono/jwt";
import { eq } from "drizzle-orm";
import type { AppEnv } from "../types";

const RegisterBody = z.object({
  email: z.email().max(254),
  password: z.string().min(8).max(128),
});

const LoginBody = z.object({
  email: z.string().max(254),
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

export function authRoutes(deps: { db: Db; jwtSecret: string }) {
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
    });
}
