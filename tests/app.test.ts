import { describe, expect, spyOn, test } from "bun:test";
import { normalizeStoredUrls } from "../src/db/migrate";
import { loadEnv } from "../src/env";
import type { ErrorBody } from "../src/errors";
import { clientIp, parseTrustedProxies, type TrustedProxy } from "../src/middleware/rateLimit";
import {
  SECRET,
  testAppWithDb,
  testApp,
  signIn,
  post,
  quiet,
  fromIp,
  type App,
  type Item,
} from "./helpers";

describe("health", () => {
  test("GET /api/health → 200 without a token, with X-Request-Id", async () => {
    const res = await testApp().request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  test("a broken database → 500 internal_error", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    db.$client.run("drop table users"); // like migrations that never ran
    const res = await app.request("/api/health");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error" });
    log.mockRestore();
  });
});

describe("errors", () => {
  test("an unknown route → 404 not_found ErrorBody", async () => {
    const res = await testApp().request("/api/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "Not found",
      code: "not_found",
      requestId: expect.any(String),
    });
  });

  test("an unexpected error → 500 with a generic message; details only in the log", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    db.$client.run("drop table bookmark_tags");
    db.$client.run("drop table bookmarks");
    const res = await app.request("/api/bookmarks", { headers: auth });
    expect(res.status).toBe(500);
    const body = (await res.json()) as ErrorBody;
    expect(body).toEqual({
      error: "Internal server error",
      code: "internal_error",
      requestId: expect.any(String),
    });
    const logged = String(log.mock.calls.at(-1)?.[0]);
    expect(logged).toContain("no such table");
    expect(logged).toContain(body.requestId);
    log.mockRestore();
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
    expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(clientKey("1.2.3.4")).toBe("1.2.3.4");
  });
});

describe("database", () => {
  test("deleting a user removes their bookmarks, tags and links (foreign_keys = ON)", async () => {
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    await post(app, auth, { url: "https://x.com", title: "X", tags: ["a"] });
    db.$client.run("delete from users");
    for (const table of ["bookmarks", "tags", "bookmark_tags"]) {
      expect(db.$client.query(`select count(*) as n from ${table}`).get()).toEqual({ n: 0 });
    }
  });
});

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

  test("merges when the older row is the one to rewrite and the newer one is already clean", async () => {
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    const old = (await (
      await post(app, auth, { url: "https://e.com/x", title: "Old", tags: ["x"] })
    ).json()) as { bookmark: Item };
    await Bun.sleep(2); // created_at decides which row is older
    await post(app, auth, { url: "https://e.com/a", title: "New", tags: ["y"] });
    db.$client.run("update bookmarks set url = ? where id = ?", [
      "HTTPS://E.COM/a",
      old.bookmark.id,
    ]);
    expect(normalizeStoredUrls(db)).toBe(2); // one merge, one rewrite
    const res = await app.request(`/api/bookmarks/${old.bookmark.id}`, {
      headers: auth,
    });
    const { bookmark } = (await res.json()) as { bookmark: Item };
    expect(bookmark.url).toBe("https://e.com/a");
    expect(bookmark.title).toBe("Old");
    expect(bookmark.tags.map((t) => t.name)).toEqual(["x", "y"]);
    expect(
      db.$client.query("select count(*) as n from bookmarks").get(),
    ).toEqual({ n: 1 });
  });

  test("never merges across users, skips non-URLs, and a second run changes nothing", async () => {
    const { app, db } = testAppWithDb();
    const ids: string[] = [];
    for (const url of ["https://e.com/a", "https://e.com/b", "https://e.com/c"]) {
      const auth = await signIn(app);
      const res = await post(app, auth, { url, title: "T" });
      ids.push(((await res.json()) as { bookmark: Item }).bookmark.id);
    }
    const setUrl = (url: string, id: string | undefined) =>
      db.$client.run("update bookmarks set url = ? where id = ?", [url, id ?? ""]);
    setUrl("HTTPS://E.COM/a", ids[0]);
    setUrl("HTTPS://E.COM/a", ids[1]); // another user, same page
    setUrl("not a url", ids[2]);
    expect(normalizeStoredUrls(db)).toBe(2);
    expect(
      db.$client.query("select url from bookmarks order by url").all(),
    ).toEqual([
      { url: "https://e.com/a" },
      { url: "https://e.com/a" },
      { url: "not a url" },
    ]);
    expect(normalizeStoredUrls(db)).toBe(0);
  });
});

describe("rate limits behind a proxy", () => {
  const behind = (header = "x-forwarded-for"): TrustedProxy => ({
    proxies: parseTrustedProxies("10.0.0.0/8"),
    header,
  });
  // One login attempt. The limiter runs before validation, so "{}" is enough.
  const attempt = (app: App, socketIp: string, headers: Record<string, string> = {}) =>
    app.request(
      "/api/auth/login",
      { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" },
      fromIp(socketIp),
    );
  const limited = async (app: App, socketIp: string, headers?: Record<string, string>) =>
    (await attempt(app, socketIp, headers)).status === 429;

  test("without TRUSTED_PROXY a forged X-Forwarded-For is ignored", async () => {
    const log = quiet();
    const app = testApp();
    for (let i = 0; i < 10; i++)
      expect(await limited(app, "203.0.113.7", { "x-forwarded-for": `198.51.100.${i}` })).toBe(false);
    expect(await limited(app, "203.0.113.7", { "x-forwarded-for": "198.51.100.99" })).toBe(true);
    log.mockRestore();
  });

  test("with TRUSTED_PROXY two clients behind one proxy get separate limits", async () => {
    const log = quiet();
    const app = testAppWithDb(undefined, undefined, behind()).app;
    const a = { "x-forwarded-for": "203.0.113.1" };
    for (let i = 0; i < 10; i++) expect(await limited(app, "10.0.0.2", a)).toBe(false);
    expect(await limited(app, "10.0.0.2", a)).toBe(true);
    expect(await limited(app, "10.0.0.2", { "x-forwarded-for": "203.0.113.2" })).toBe(false);
    log.mockRestore();
  });

  test("forged entries left of the client's address don't reset the limit", async () => {
    const log = quiet();
    const app = testAppWithDb(undefined, undefined, behind()).app;
    // the client sent "198.51.100.i", the outer proxy appended 203.0.113.1, the inner one 10.0.0.5
    for (let i = 0; i < 10; i++)
      expect(
        await limited(app, "10.0.0.2", { "x-forwarded-for": `198.51.100.${i}, 203.0.113.1, 10.0.0.5` }),
      ).toBe(false);
    expect(await limited(app, "10.0.0.2", { "x-forwarded-for": "203.0.113.1" })).toBe(true);
    log.mockRestore();
  });

  test("a request that doesn't come from a trusted proxy can't use the header", async () => {
    const log = quiet();
    const app = testAppWithDb(undefined, undefined, behind()).app;
    for (let i = 0; i < 10; i++)
      expect(await limited(app, "203.0.113.9", { "x-forwarded-for": `198.51.100.${i}` })).toBe(false);
    expect(await limited(app, "203.0.113.9", { "x-forwarded-for": "198.51.100.99" })).toBe(true);
    log.mockRestore();
  });

  test("TRUSTED_PROXY_HEADER picks the header, and X-Forwarded-For is then ignored", async () => {
    const log = quiet();
    const app = testAppWithDb(undefined, undefined, behind("cf-connecting-ip")).app;
    for (let i = 0; i < 10; i++)
      expect(
        await limited(app, "10.0.0.2", {
          "cf-connecting-ip": "203.0.113.1",
          "x-forwarded-for": `198.51.100.${i}`,
        }),
      ).toBe(false);
    expect(await limited(app, "10.0.0.2", { "cf-connecting-ip": "203.0.113.1" })).toBe(true);
    expect(await limited(app, "10.0.0.2", { "cf-connecting-ip": "203.0.113.2" })).toBe(false);
    log.mockRestore();
  });

  test("forwarded IPv6 clients are still keyed by /64", async () => {
    const log = quiet();
    const app = testAppWithDb(undefined, undefined, behind()).app;
    for (let i = 1; i <= 10; i++)
      expect(await limited(app, "10.0.0.2", { "x-forwarded-for": `2001:db8:1:2::${i}` })).toBe(false);
    expect(await limited(app, "10.0.0.2", { "x-forwarded-for": "[2001:db8:1:2::99]:443" })).toBe(true);
    expect(await limited(app, "10.0.0.2", { "x-forwarded-for": "2001:db8:1:3::1" })).toBe(false);
    log.mockRestore();
  });
});

describe("clientIp", () => {
  const trust: TrustedProxy = {
    proxies: parseTrustedProxies("10.0.0.0/8, ::1"),
    header: "x-forwarded-for",
  };

  test("picks the rightmost address that isn't a trusted proxy", () => {
    expect(clientIp("10.0.0.1", "1.1.1.1, 203.0.113.4, 10.0.0.9", trust)).toBe("203.0.113.4");
    expect(clientIp("::ffff:10.0.0.1", "203.0.113.4", trust)).toBe("203.0.113.4");
    expect(clientIp("::1", "203.0.113.4:5555", trust)).toBe("203.0.113.4");
  });

  test("falls back to the last trusted hop on a missing or malformed header", () => {
    expect(clientIp("10.0.0.1", undefined, trust)).toBe("10.0.0.1");
    expect(clientIp("10.0.0.1", "", trust)).toBe("10.0.0.1");
    expect(clientIp("10.0.0.1", "203.0.113.4, garbage", trust)).toBe("10.0.0.1");
    expect(clientIp("10.0.0.1", "garbage, 10.0.0.7", trust)).toBe("10.0.0.7");
    expect(clientIp("10.0.0.1", "10.0.0.8, 10.0.0.7", trust)).toBe("10.0.0.8");
  });

  test("ignores the header when the setting is off or the peer isn't trusted", () => {
    expect(clientIp("10.0.0.1", "203.0.113.4", undefined)).toBe("10.0.0.1");
    expect(clientIp("203.0.113.9", "203.0.113.4", trust)).toBe("203.0.113.9");
  });
});

describe("TRUSTED_PROXY setting", () => {
  const base = { JWT_SECRET: SECRET };

  test("unset or empty is off; a list parses; the header defaults to X-Forwarded-For", () => {
    expect(loadEnv(base).TRUSTED_PROXY).toBeUndefined();
    expect(loadEnv({ ...base, TRUSTED_PROXY: " " }).TRUSTED_PROXY).toBeUndefined();
    const env = loadEnv({ ...base, TRUSTED_PROXY: "10.0.0.0/8, 127.0.0.1, fd00::/8" });
    expect(env.TRUSTED_PROXY?.check("10.9.9.9", "ipv4")).toBe(true);
    expect(env.TRUSTED_PROXY?.check("127.0.0.1", "ipv4")).toBe(true);
    expect(env.TRUSTED_PROXY?.check("127.0.0.2", "ipv4")).toBe(false);
    expect(env.TRUSTED_PROXY?.check("fd12::1", "ipv6")).toBe(true);
    expect(env.TRUSTED_PROXY_HEADER).toBe("x-forwarded-for");
    expect(loadEnv({ ...base, TRUSTED_PROXY_HEADER: "CF-Connecting-IP" }).TRUSTED_PROXY_HEADER).toBe(
      "cf-connecting-ip",
    );
  });

  test.each(["localhost", "10.0.0.0/33", "10.0.0.0/8/1", "::1/x", "999.1.1.1"])(
    "TRUSTED_PROXY=%p stops startup",
    (value) => {
      const log = quiet();
      const exit = spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      expect(() => loadEnv({ ...base, TRUSTED_PROXY: value })).toThrow("exit");
      exit.mockRestore();
      log.mockRestore();
    },
  );
});
