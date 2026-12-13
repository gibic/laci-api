import { lookup } from "node:dns/promises";
import { loadEnv } from "./env";
import { createDb } from "./db";
import { createApp } from "./app";

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
const app = createApp({
  db,
  jwtSecret: env.JWT_SECRET,
  net: { fetch, lookup: (hostname) => lookup(hostname, { all: true }) },
  trustedProxy: env.TRUSTED_PROXY && {
    proxies: env.TRUSTED_PROXY,
    header: env.TRUSTED_PROXY_HEADER,
  },
});

// Hono's env must be { server } so the rate limiter can read the client IP.
const server = Bun.serve({
  port: env.PORT,
  fetch: (req, server) => app.fetch(req, { server }),
});
console.log(`Listening on ${server.url}`);
