import type { JwtVariables } from "hono/jwt";
import type { Db } from "./db";
import type { TrustedProxy } from "./middleware/rateLimit";
import type { NetDeps } from "./services/ssrf";

export type AppEnv = {
  Bindings: { server?: Bun.Server<undefined> };
  Variables: {
    requestId: string;
    userId: string;
    // The token's version, checked equal to users.token_version by requireAuth.
    tokenVersion: number;
  } & JwtVariables;
};

export type AppDeps = {
  db: Db;
  jwtSecret: string;
  net: NetDeps;
  scrapeTimeoutMs?: number;
  // Set from TRUSTED_PROXY; unset means rate limits key on the socket IP.
  trustedProxy?: TrustedProxy;
};
