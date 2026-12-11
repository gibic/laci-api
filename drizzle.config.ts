import { defineConfig } from "drizzle-kit";
import { DEFAULT_DB_PATH } from "./src/env";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? DEFAULT_DB_PATH,
  },
});
