import { loadEnv } from "./env";
import { createDb } from "./db";
import { createApp } from "./app";

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
const app = createApp({ db, jwtSecret: env.JWT_SECRET });

const server = Bun.serve({ port: env.PORT, fetch: app.fetch });
console.log(`Listening on ${server.url}`);
