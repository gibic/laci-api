import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authRoutes } from "./routes/auth";
import { bookmarkRoutes } from "./routes/bookmarks";
import type { AppEnv, AppDeps } from "./types";
import { type ErrorBody, safeMessage, toAppError } from "./errors";
import { createRateLimiter, rateLimitByIp } from "./middleware/rateLimit";
import { requestId } from "./middleware/requestId";

export function createApp(deps: AppDeps) {
  const authLimit = createRateLimiter(10, 60_000);

  const app = new Hono<AppEnv>()
    .use(requestId)
    .use(bodyLimit({ maxSize: 64 * 1024 }))
    .use("/api/auth/register", rateLimitByIp(authLimit))
    .use("/api/auth/login", rateLimitByIp(authLimit))
    .route("/api/auth", authRoutes(deps))
    .route("/api/bookmarks", bookmarkRoutes(deps));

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
