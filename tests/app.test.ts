import { describe, expect, test } from "bun:test";
import { normalizeStoredUrls } from "../src/db/migrate";
import type { ErrorBody } from "../src/errors";
import { testAppWithDb, testApp, signIn, post, quiet, type Item } from "./helpers";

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
