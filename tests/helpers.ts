import { spyOn } from "bun:test";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import type { TrustedProxy } from "../src/middleware/rateLimit";
import type { NetDeps } from "../src/services/ssrf";

type Address = { address: string; family: number };

// ---------- fake network ----------

// A fake DNS: names not in the table resolve to a public address.
export function fakeLookup(
  table: Record<string, string[]> = {},
): NetDeps["lookup"] {
  return async (hostname) => {
    const ips = table[hostname] ?? ["93.184.215.14"];
    return ips.map(
      (address): Address => ({
        address,
        family: address.includes(":") ? 6 : 4,
      }),
    );
  };
}

type FakeAnswer =
  | Response
  | ((init: RequestInit) => Response | Promise<Response>);

// A fake fetch that answers by exact URL. Anything else is a test bug, so it throws.
// A Response body can be read once: use a function to answer the same URL twice.
// `calls` records every URL that was requested, in order.
export function fakeFetch(routes: Record<string, FakeAnswer> = {}) {
  const calls: string[] = [];
  const fetch: NetDeps["fetch"] = async (input, init) => {
    calls.push(input);
    const answer = routes[input];
    if (!answer) throw new Error(`fakeFetch: no route for ${input}`);
    return typeof answer === "function" ? answer(init) : answer;
  };
  return Object.assign(fetch, { calls });
}

export function fakeNet(parts: Partial<NetDeps> = {}): NetDeps {
  return {
    fetch: parts.fetch ?? fakeFetch(),
    lookup: parts.lookup ?? fakeLookup(),
  };
}

export const html = (body: string, contentType = "text/html; charset=utf-8") =>
  new Response(body, { status: 200, headers: { "content-type": contentType } });

export const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

// ---------- test app ----------

export const SECRET = "test-secret-test-secret-test-secret-123";

export const testAppWithDb = (
  net: NetDeps = fakeNet(),
  scrapeTimeoutMs?: number,
  trustedProxy?: TrustedProxy,
) => {
  const db = createDb(":memory:");
  migrate(db, { migrationsFolder: "./drizzle" });
  const app = createApp({
    db,
    jwtSecret: SECRET,
    net,
    scrapeTimeoutMs,
    trustedProxy,
  });
  return { app, db };
};

// Hono env for app.request, so the rate limiter sees this socket IP.
export const fromIp = (address: string) => ({
  server: {
    requestIP: () => ({ address, family: address.includes(":") ? "IPv6" : "IPv4", port: 40000 }),
  } as unknown as Bun.Server<undefined>,
});

export const testApp = (net?: NetDeps) => testAppWithDb(net).app;
export type App = ReturnType<typeof testApp>;

let userCount = 0;

// Registers a fresh user and returns the Authorization header for them.
export async function signIn(app: App): Promise<Record<string, string>> {
  const email = `user${++userCount}@example.com`;
  const body = JSON.stringify({ email, password: "password123" });
  const headers = { "content-type": "application/json" };
  await app.request("/api/auth/register", { method: "POST", headers, body });
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers,
    body,
  });
  const { token } = (await res.json()) as { token: string };
  return { Authorization: `Bearer ${token}` };
}

export const post = (app: App, auth: Record<string, string>, body: unknown) =>
  app.request("/api/bookmarks", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export const send = (
  app: App,
  auth: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
) =>
  app.request(path, {
    method,
    headers: { ...auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export const quiet = () => spyOn(console, "error").mockImplementation(() => {});

export type Item = {
  id: string;
  title: string;
  url: string;
  description: string | null;
  image_url: string | null;
  favicon_url: string | null;
  updated_at: number;
  tags: { name: string }[];
};
