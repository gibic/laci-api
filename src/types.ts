import type { JwtVariables } from "hono/jwt";
import type { Db } from "./db";
import type { NetDeps } from "./services/ssrf";

export type AppEnv = {
  Bindings: { server?: Bun.Server<undefined> };
  Variables: { requestId: string; userId: string } & JwtVariables;
};

export type AppDeps = {
  db: Db;
  jwtSecret: string;
  net: NetDeps;
  scrapeTimeoutMs?: number;
};
