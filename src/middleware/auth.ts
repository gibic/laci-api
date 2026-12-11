import { defineMiddleware } from "hono/handler";
import { jwt } from "hono/jwt";
import { AppError } from "../errors";
import type { AppEnv } from "../types";

export const requireAuth = (secret: string) => {
  const verifyJwt = jwt({ secret, alg: "HS256" });

  return defineMiddleware<AppEnv>((c, next) =>
    verifyJwt(c, async () => {
      const payload: unknown = c.get("jwtPayload");
      const sub =
        typeof payload === "object" && payload !== null && "sub" in payload
          ? payload.sub
          : undefined;
      if (typeof sub !== "string" || sub === "") {
        throw new AppError("unauthorized", "Unauthorized");
      }
      c.set("userId", sub);
      await next();
    }),
  );
};
