import { defineMiddleware } from "hono/handler";
import type { AppEnv } from "../types";

export const requestId = defineMiddleware<AppEnv>(async (c, next) => {
  const id = crypto.randomUUID();
  c.set("requestId", id);
  c.header("X-Request-Id", id);
  await next();
});
