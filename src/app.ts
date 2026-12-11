import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requestId } from "./middleware/requestId";
import type { AppEnv, AppDeps } from "./types";
import { type ErrorBody, safeMessage, toAppError } from "./errors";

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>()
    .use(requestId)
    .use(bodyLimit({ maxSize: 64 * 1024 }))
    .get("/health", (c) => c.json({ ok: true, requestId: c.get("requestId") }));

  app.onError((err, c) => {
    const appError = toAppError(err);
    const requestId = c.get("requestId") ?? "unknown";
    console.error(
      JSON.stringify({
        requestId,
        code: appError.code,
        message: safeMessage(appError.cause ?? err),
      }),
    );
    const body: ErrorBody = {
      error: appError.message,
      code: appError.code,
      requestId,
    };
    return c.json(body, appError.status, appError.headers);
  });
  app.notFound((c) => {
    const body: ErrorBody = {
      error: "Not found",
      code: "not_found",
      requestId: c.get("requestId") ?? "unknown",
    };
    return c.json(body, 404);
  });
  return app;
}

export type AppType = ReturnType<typeof createApp>;
