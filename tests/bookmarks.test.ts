import { describe, expect, setSystemTime, test } from "bun:test";
import { testAppWithDb, testApp, signIn, post, send, quiet, type Item } from "./helpers";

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
