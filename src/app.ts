import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type ErrorBody, safeMessage, toAppError } from "./errors";
import { createRateLimiter, rateLimitByIp } from "./middleware/rateLimit";
import { requestId } from "./middleware/requestId";
import { authRoutes } from "./routes/auth";
import {
  bookmarkRoutes,
  IMPORT_MAX_BYTES,
  IMPORT_PATH,
} from "./routes/bookmarks";
import { tagRoutes } from "./routes/tags";
import type { AppDeps, AppEnv } from "./types";

export function createApp(deps: AppDeps) {
  // Created per app, so every test app starts with empty counters.
  const authLimit = createRateLimiter(10, 60_000); // per IP, login + register
  const scrapeLimit = createRateLimiter(30, 60_000); // per user, page fetches
  const importLimit = createRateLimiter(5, 60_000); // per user, file imports
  const passwordLimit = createRateLimiter(10, 60_000); // per user, password checks

  // Bookmark files are big; every other body stays small.
  const smallBody = bodyLimit({ maxSize: 64 * 1024 });
  const importBody = bodyLimit({ maxSize: IMPORT_MAX_BYTES });

  const app = new Hono<AppEnv>()
    .use(requestId) // first, so even a 413 has a request id
    .use((c, next) =>
      c.req.path === IMPORT_PATH ? importBody(c, next) : smallBody(c, next),
    )
    .use("/api/auth/register", rateLimitByIp(authLimit, deps.trustedProxy))
    .use("/api/auth/login", rateLimitByIp(authLimit, deps.trustedProxy))
    .get("/api/health", (c) => {
      // select 1 alone never reads the file; this throws if the DB or its tables are broken
      deps.db.$client.query("select 1 from users limit 1").get();
      return c.json({ ok: true }, 200);
    })
    .route("/api/auth", authRoutes({ ...deps, passwordLimit }))
    .route("/api/bookmarks", bookmarkRoutes({ ...deps, scrapeLimit, importLimit }))
    .route("/api/tags", tagRoutes(deps));

  app.onError((err, c) => {
    const appError = toAppError(err);
    const requestId = c.get("requestId") ?? "unknown";
    console.error(
      JSON.stringify({
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: appError.status,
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
