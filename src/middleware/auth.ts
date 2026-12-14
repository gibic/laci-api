import { eq } from "drizzle-orm";
import { defineMiddleware } from "hono/handler";
import { jwt } from "hono/jwt";
import type { Db } from "../db";
import { users } from "../db/schema";
import { AppError } from "../errors";
import type { AppEnv } from "../types";

// The token's `ver` claim, or undefined when it isn't a usable version.
// Tokens signed before token_version existed have no `ver`: they count as 0.
function tokenVersion(payload: object): number | undefined {
  if (!("ver" in payload)) return 0;
  const ver = payload.ver;
  return typeof ver === "number" && Number.isSafeInteger(ver) && ver >= 0
    ? ver
    : undefined;
}

export const requireAuth = (deps: { db: Db; jwtSecret: string }) => {
  const verifyJwt = jwt({ secret: deps.jwtSecret, alg: "HS256" });

  return defineMiddleware<AppEnv>((c, next) =>
    verifyJwt(c, async () => {
      const payload: unknown = c.get("jwtPayload");
      if (typeof payload !== "object" || payload === null) {
        throw new AppError("unauthorized", "Unauthorized");
      }
      const sub = "sub" in payload ? payload.sub : undefined;
      const ver = tokenVersion(payload);
      if (typeof sub !== "string" || sub === "" || ver === undefined) {
        throw new AppError("unauthorized", "Unauthorized");
      }

      // A deleted user, or a token older than the user's last version bump,
      // is refused like a bad signature, so callers can't tell which it was.
      const user = deps.db
        .select({ tokenVersion: users.tokenVersion })
        .from(users)
        .where(eq(users.id, sub))
        .get();
      if (!user || user.tokenVersion !== ver) {
        throw new AppError("unauthorized", "Unauthorized");
      }

      c.set("userId", sub);
      c.set("tokenVersion", ver);
      await next();
    }),
  );
};
