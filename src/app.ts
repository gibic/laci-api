import { Hono } from "hono";
import { requestId } from "./middleware/requestId";
import type { AppEnv, AppDeps } from "./types";

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>()
    .use(requestId)
    .get("/health", (c) => c.json({ ok: true, requestId: c.get("requestId") }));

  return app;
}

export type AppType = ReturnType<typeof createApp>;
