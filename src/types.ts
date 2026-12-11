import type { Db } from "./db";

export type AppEnv = {
  Variables: { requestId: string; userId: string };
};

export type AppDeps = {
  db: Db;
  jwtSecret: string;
};
