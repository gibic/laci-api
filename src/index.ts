import { Hono } from "hono";
import { loadEnv } from "./env";

const env = loadEnv();
const app = new Hono();

app.get("/health", (c) => c.json({ ok: true }));

const server = Bun.serve({ port: env.PORT, fetch: app.fetch });
console.log(`Listening on ${server.url}`);
