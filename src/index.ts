import { Hono } from "hono";
import { loadEnv } from "./env";
import { createDb } from "./db";

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
const app = new Hono();

app.get("/health", (c) => c.json({ ok: true }));

const server = Bun.serve({ port: env.PORT, fetch: app.fetch });
console.log(`Listening on ${server.url}`);
