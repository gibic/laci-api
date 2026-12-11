import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sign } from "hono/jwt";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { normalizeStoredUrls } from "../src/db/migrate";
import type { NetDeps } from "../src/services/ssrf";
import { fakeFetch, fakeLookup, fakeNet, html, redirect } from "./helpers";

const SECRET = "test-secret-test-secret-test-secret-123";

const testAppWithDb = (net: NetDeps = fakeNet(), scrapeTimeoutMs?: number) => {
  const db = createDb(":memory:");
  migrate(db, { migrationsFolder: "./drizzle" });
  const app = createApp({
    db,
    jwtSecret: SECRET,
    net,
    scrapeTimeoutMs,
  });
  return { app, db };
};

const testApp = (net?: NetDeps) => testAppWithDb(net).app;
type App = ReturnType<typeof testApp>;

let userCount = 0;

// Registers a fresh user and returns the Authorization header for them.
async function signIn(app: App): Promise<Record<string, string>> {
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

const post = (app: App, auth: Record<string, string>, body: unknown) =>
  app.request("/api/bookmarks", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const send = (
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

const quiet = () => spyOn(console, "error").mockImplementation(() => {});

type Item = {
  id: string;
  title: string;
  url: string;
  tags: { name: string }[];
};

describe("bookmarks", () => {
  test("a created bookmark shows up in the list", async () => {
    const app = testApp();
    const auth = await signIn(app);

    const created = await post(app, auth, {
      url: "https://hono.dev",
      title: "Hono",
    });
    expect(created.status).toBe(201);

    const res = await app.request("/api/bookmarks", { headers: auth });
    const { items } = (await res.json()) as { items: { title: string }[] };
    expect(items.map((b) => b.title)).toEqual(["Hono"]);
  });

  test("no token → 401 ErrorBody with X-Request-Id", async () => {
    const log = quiet();
    const res = await testApp().request("/api/bookmarks");
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });

  test.each([
    ["not-a-url", "validation_failed"],
    ["ftp://example.com", "validation_failed"],
    ["http://127.0.0.1", "url_not_allowed"],
    ["http://2130706433", "url_not_allowed"],
    ["http://[::ffff:127.0.0.1]", "url_not_allowed"],
    ["http://169.254.169.254/latest/meta-data", "url_not_allowed"],
    ["http://localhost:3000", "url_not_allowed"],
    ["http://internal.test", "url_not_allowed"],
  ])("%s → 400 %s, nothing saved", async (url, code) => {
    const log = quiet();
    const fetch = fakeFetch();
    const { app, db } = testAppWithDb(
      fakeNet({ fetch, lookup: fakeLookup({ "internal.test": ["10.0.0.5"] }) }),
    );
    const auth = await signIn(app);
    const res = await post(app, auth, { url });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(fetch.calls).toEqual([]);
    expect(
      db.$client.query("select count(*) as n from bookmarks").get(),
    ).toEqual({ n: 0 });
    log.mockRestore();
  });

  test("scrapes the title; tags are normalized and de-duplicated", async () => {
    const fetch = fakeFetch({
      "https://example.com/": html(
        "<html><head><title> Example   Page </title></head></html>",
      ),
    });
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);
    const res = await post(app, auth, {
      url: "https://example.com",
      tags: [" News ", "news", "Tech"],
    });
    expect(res.status).toBe(201);
    const { bookmark } = (await res.json()) as { bookmark: Item };
    expect(bookmark.title).toBe("Example Page");
    expect(bookmark.tags.map((t) => t.name)).toEqual(["news", "tech"]);
  });

  test("a redirect to 127.0.0.1 is never followed; title falls back to the hostname", async () => {
    const fetch = fakeFetch({
      "https://example.com/": redirect("http://127.0.0.1/"),
    });
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);
    const res = await post(app, auth, { url: "https://example.com" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { bookmark: Item }).bookmark.title).toBe(
      "example.com",
    );
    expect(fetch.calls).toEqual(["https://example.com/"]);
  });

  test("non-HTML and a fetch that never answers both fall back to the hostname", async () => {
    const fetch = fakeFetch({
      "https://pdf.example/": html("%PDF", "application/pdf"),
      // never answers; gives up only when the scraper's timeout aborts it, like real fetch
      "https://slow.example/": (init) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    });
    const { app } = testAppWithDb(fakeNet({ fetch }), 50);
    const auth = await signIn(app);
    const a = (await (
      await post(app, auth, { url: "https://pdf.example" })
    ).json()) as { bookmark: Item };
    expect(a.bookmark.title).toBe("pdf.example");
    const b = (await (
      await post(app, auth, { url: "https://slow.example" })
    ).json()) as { bookmark: Item };
    expect(b.bookmark.title).toBe("slow.example");
  });

  test("a body over 512 KB is cut off and still parses", async () => {
    const big = `<title>Big</title>${"x".repeat(600 * 1024)}`;
    const fetch = fakeFetch({ "https://big.example/": html(big) });
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);
    const res = await post(app, auth, { url: "https://big.example" });
    expect(((await res.json()) as { bookmark: Item }).bookmark.title).toBe(
      "Big",
    );
  });

  test("the same URL twice, once with a #fragment → 409 bookmark_exists", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    await post(app, auth, { url: "https://Example.com:443/a", title: "A" });
    const res = await post(app, auth, {
      url: "https://example.com/a#intro",
      title: "A",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "bookmark_exists" });
    log.mockRestore();
  });

  test("25 bookmarks with limit=10 → pages of 10, 10, 5, no duplicates", async () => {
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    for (let i = 0; i < 25; i++)
      await post(app, auth, { url: `https://e.com/${i}`, title: `t${i}` });
    db.$client.run("update bookmarks set created_at = 1000"); // every row shares created_at
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const qs: string = cursor ? `&cursor=${cursor}` : "";
      const res = await app.request(`/api/bookmarks?limit=10${qs}`, {
        headers: auth,
      });
      const page = (await res.json()) as {
        items: Item[];
        next_cursor: string | null;
      };
      sizes.push(page.items.length);
      seen.push(...page.items.map((b) => b.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(sizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
  });

  test("?q=50% matches literally, ?tag filters", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await post(app, auth, {
      url: "https://e.com/1",
      title: "Save 50% today",
      tags: ["deals"],
    });
    await post(app, auth, { url: "https://e.com/2", title: "Save 500 today" });
    const q = await app.request("/api/bookmarks?q=50%25", { headers: auth });
    expect(
      ((await q.json()) as { items: Item[] }).items.map((b) => b.title),
    ).toEqual(["Save 50% today"]);
    const t = await app.request("/api/bookmarks?tag=Deals", { headers: auth });
    expect(
      ((await t.json()) as { items: Item[] }).items.map((b) => b.title),
    ).toEqual(["Save 50% today"]);
  });

  test("PATCH tags: [] removes tags and deletes orphans; DELETE → 204", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const created = await post(app, auth, {
      url: "https://e.com",
      title: "E",
      tags: ["a", "b"],
    });
    const { bookmark } = (await created.json()) as { bookmark: Item };
    const patched = await send(
      app,
      auth,
      "PATCH",
      `/api/bookmarks/${bookmark.id}`,
      { tags: [], title: "New" },
    );
    expect(patched.status).toBe(200);
    expect(
      ((await patched.json()) as { bookmark: Item }).bookmark,
    ).toMatchObject({ title: "New", tags: [] });
    const tagsRes = await app.request("/api/tags", { headers: auth });
    expect(await tagsRes.json()).toEqual({ tags: [] });
    const del = await send(
      app,
      auth,
      "DELETE",
      `/api/bookmarks/${bookmark.id}`,
    );
    expect(del.status).toBe(204);
  });

  test("user A gets 404 on user B's bookmark", async () => {
    const log = quiet();
    const app = testApp();
    const a = await signIn(app);
    const b = await signIn(app);
    const { bookmark } = (await (
      await post(app, b, { url: "https://e.com", title: "B" })
    ).json()) as { bookmark: Item };
    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", { title: "x" }],
      ["DELETE", undefined],
    ] as const) {
      const res = await send(
        app,
        a,
        method,
        `/api/bookmarks/${bookmark.id}`,
        body,
      );
      expect(res.status).toBe(404);
    }
    const still = await send(app, b, "GET", `/api/bookmarks/${bookmark.id}`);
    expect(((await still.json()) as { bookmark: Item }).bookmark.title).toBe(
      "B",
    );
    log.mockRestore();
  });

  test("the 11th login in a minute → 429 with Retry-After", async () => {
    const log = quiet();
    const app = testApp();
    const body = JSON.stringify({
      email: "x@example.com",
      password: "wrong-password",
    });
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    };
    for (let i = 0; i < 10; i++)
      expect((await app.request("/api/auth/login", init)).status).toBe(401);
    const res = await app.request("/api/auth/login", init);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    log.mockRestore();
  });

  test("a body over 64 KB → 413 payload_too_large", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    const res = await post(app, auth, {
      url: "https://e.com",
      title: "x".repeat(70_000),
    });
    expect(res.status).toBe(413);
    log.mockRestore();
  });

  test("an archived bookmark leaves the default list and shows under ?archived=true", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const a = (await (
      await post(app, auth, { url: "https://a.com", title: "A" })
    ).json()) as { bookmark: Item };
    await post(app, auth, { url: "https://b.com", title: "B" });
    const patched = await send(
      app,
      auth,
      "PATCH",
      `/api/bookmarks/${a.bookmark.id}`,
      { is_archived: true },
    );
    expect(await patched.json()).toMatchObject({
      bookmark: { is_archived: true },
    });
    const titles = async (path: string) =>
      (
        (await (await app.request(path, { headers: auth })).json()) as {
          items: Item[];
        }
      ).items.map((b) => b.title);
    expect(await titles("/api/bookmarks")).toEqual(["B"]);
    expect(await titles("/api/bookmarks?archived=true")).toEqual(["A"]);
  });

  test("PATCH {} → 400 validation_failed", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    const { bookmark } = (await (
      await post(app, auth, { url: "https://e.com", title: "E" })
    ).json()) as { bookmark: Item };
    const res = await send(
      app,
      auth,
      "PATCH",
      `/api/bookmarks/${bookmark.id}`,
      {},
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    log.mockRestore();
  });

  test("PATCH title only keeps tags and created_at, moves updated_at", async () => {
    const app = testApp();
    const auth = await signIn(app);
    type Full = Item & { created_at: number; updated_at: number };
    const { bookmark: before } = (await (
      await post(app, auth, { url: "https://e.com", title: "E", tags: ["x"] })
    ).json()) as { bookmark: Full };
    setSystemTime(new Date(Date.now() + 60_000));
    try {
      const res = await send(
        app,
        auth,
        "PATCH",
        `/api/bookmarks/${before.id}`,
        { title: "New" },
      );
      const { bookmark: after } = (await res.json()) as { bookmark: Full };
      expect(after.title).toBe("New");
      expect(after.tags.map((t) => t.name)).toEqual(["x"]);
      expect(after.created_at).toBe(before.created_at);
      expect(after.updated_at).toBeGreaterThan(before.updated_at);
    } finally {
      setSystemTime();
    }
  });

  test("a broken ?cursor → 400 validation_failed", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    for (const cursor of [
      "garbage",
      Buffer.from("notanumber:id").toString("base64url"),
      Buffer.from("123:").toString("base64url"),
    ]) {
      const res = await app.request(`/api/bookmarks?cursor=${cursor}`, {
        headers: auth,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "validation_failed" });
    }
    log.mockRestore();
  });

  test("two users can save the same URL", async () => {
    const app = testApp();
    const a = await signIn(app);
    const b = await signIn(app);
    expect((await post(app, a, { url: "https://e.com", title: "E" })).status).toBe(201);
    expect((await post(app, b, { url: "https://e.com", title: "E" })).status).toBe(201);
  });

  test("DELETE removes orphan tags but keeps tags still in use", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const { bookmark } = (await (
      await post(app, auth, { url: "https://x.com", title: "X", tags: ["a", "b"] })
    ).json()) as { bookmark: Item };
    await post(app, auth, { url: "https://y.com", title: "Y", tags: ["b"] });
    const del = await send(app, auth, "DELETE", `/api/bookmarks/${bookmark.id}`);
    expect(del.status).toBe(204);
    const res = await app.request("/api/tags", { headers: auth });
    const { tags } = (await res.json()) as {
      tags: { name: string; count: number }[];
    };
    expect(tags.map(({ name, count }) => ({ name, count }))).toEqual([
      { name: "b", count: 1 },
    ]);
  });

  test.each([
    ["11 tags", Array.from({ length: 11 }, (_, i) => `t${i}`)],
    ["a 33-char tag", ["x".repeat(33)]],
    ["a blank tag", ["   "]],
  ])("%s → 400 validation_failed", async (_, tags) => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    const res = await post(app, auth, { url: "https://e.com", title: "E", tags });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    log.mockRestore();
  });

  test("the 31st scrape in a minute → 429; a bookmark with a title is not limited", async () => {
    const log = quiet();
    const app = testApp(); // fakeFetch has no routes: every scrape falls back to the hostname
    const auth = await signIn(app);
    for (let i = 0; i < 30; i++)
      expect((await post(app, auth, { url: `https://e.com/${i}` })).status).toBe(201);
    const res = await post(app, auth, { url: "https://e.com/30" });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    const titled = await post(app, auth, { url: "https://e.com/30", title: "T" });
    expect(titled.status).toBe(201);
    log.mockRestore();
  });
});

describe("tags", () => {
  test("GET /api/tags: counts, sorted by name, only your own", async () => {
    const app = testApp();
    const a = await signIn(app);
    const b = await signIn(app);
    await post(app, a, { url: "https://1.com", title: "1", tags: ["b", "a"] });
    await post(app, a, { url: "https://2.com", title: "2", tags: ["a"] });
    await post(app, b, { url: "https://3.com", title: "3", tags: ["z", "a"] });
    const res = await app.request("/api/tags", { headers: a });
    const { tags } = (await res.json()) as {
      tags: { name: string; count: number }[];
    };
    expect(tags.map(({ name, count }) => ({ name, count }))).toEqual([
      { name: "a", count: 2 },
      { name: "b", count: 1 },
    ]);
  });
});

describe("health", () => {
  test("GET /api/health → 200 without a token, with X-Request-Id", async () => {
    const res = await testApp().request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });
});

describe("auth", () => {
  test("register returns a token, and /me works with it", async () => {
    const app = testApp();
    const headers = { "content-type": "application/json" };
    const body = JSON.stringify({
      email: "New@Example.com",
      password: "password123",
    });
    const res = await app.request("/api/auth/register", {
      method: "POST",
      headers,
      body,
    });
    expect(res.status).toBe(201);
    const { user, token } = (await res.json()) as {
      user: { email: string };
      token: string;
    };
    expect(user.email).toBe("new@example.com");
    const me = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      email: "new@example.com",
      created_at: expect.any(Number),
    });
  });

  test("/me with the token of a deleted user → 401", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    db.$client.run("delete from users");
    const res = await app.request("/api/auth/me", { headers: auth });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });

  const authPost = (app: App, path: string, body: unknown) =>
    app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("the same email twice, in another case → 409 email_taken", async () => {
    const log = quiet();
    const app = testApp();
    await authPost(app, "register", { email: "dup@example.com", password: "password123" });
    const res = await authPost(app, "register", {
      email: "DUP@Example.com",
      password: "password123",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "email_taken" });
    log.mockRestore();
  });

  test.each([
    ["not-an-email", "password123"],
    ["ok@example.com", "short"],
  ])("register %s / %s → 400 validation_failed", async (email, password) => {
    const log = quiet();
    const res = await authPost(testApp(), "register", { email, password });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    log.mockRestore();
  });

  test("wrong password and unknown email give the same 401; login ignores email case", async () => {
    const log = quiet();
    const app = testApp();
    await authPost(app, "register", { email: "me@example.com", password: "password123" });
    const ok = await authPost(app, "login", {
      email: "ME@Example.com",
      password: "password123",
    });
    expect(ok.status).toBe(200);
    const bodyOf = async (res: Response) => {
      expect(res.status).toBe(401);
      const { requestId: _, ...rest } = (await res.json()) as Record<string, unknown>;
      return rest;
    };
    const wrongPassword = await bodyOf(
      await authPost(app, "login", { email: "me@example.com", password: "wrong-password" }),
    );
    const unknownEmail = await bodyOf(
      await authPost(app, "login", { email: "nobody@example.com", password: "password123" }),
    );
    expect(wrongPassword).toEqual(unknownEmail);
    log.mockRestore();
  });

  test.each([
    ["signed with another secret", () => sign({ sub: "u", exp: now() + 60 }, "another-secret-another-secret-12345", "HS256")],
    ["expired", () => sign({ sub: "u", exp: now() - 60 }, SECRET, "HS256")],
    ["without sub", () => sign({ exp: now() + 60 }, SECRET, "HS256")],
    ["not a JWT", async () => "garbage"],
  ])("a token %s → 401", async (_, makeToken) => {
    const log = quiet();
    const res = await testApp().request("/api/bookmarks", {
      headers: { Authorization: `Bearer ${await makeToken()}` },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });
});

const now = () => Math.floor(Date.now() / 1000);

describe("normalizeStoredUrls", () => {
  test("rewrites old URLs and merges duplicates, keeping tags", async () => {
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    const keep = (await (
      await post(app, auth, { url: "https://e.com/a", title: "A", tags: ["x"] })
    ).json()) as { bookmark: Item };
    const dup = (await (
      await post(app, auth, { url: "https://e.com/b", title: "B", tags: ["y"] })
    ).json()) as { bookmark: Item };
    // pretend B was saved before normalization, as the same page in another spelling
    db.$client.run("update bookmarks set url = ? where id = ?", [
      "HTTPS://E.COM:443/a#top",
      dup.bookmark.id,
    ]);
    expect(normalizeStoredUrls(db)).toBe(1);
    const res = await app.request(`/api/bookmarks/${keep.bookmark.id}`, {
      headers: auth,
    });
    const { bookmark } = (await res.json()) as { bookmark: Item };
    expect(bookmark.tags.map((t) => t.name)).toEqual(["x", "y"]);
    expect(
      db.$client.query("select count(*) as n from bookmarks").get(),
    ).toEqual({ n: 1 });
  });
});

describe("rate limit keys", () => {
  test("IPv6 addresses in one /64 share a key", async () => {
    const { clientKey } = await import("../src/middleware/rateLimit");
    expect(clientKey("2001:db8:1:2::1")).toBe(
      clientKey("2001:db8:1:2:ffff::9"),
    );
    expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
  });
});
