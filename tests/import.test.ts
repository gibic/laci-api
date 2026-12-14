import { describe, expect, test } from "bun:test";
import { bookmarks } from "../src/db/schema";
import {
  type App,
  fakeFetch,
  fakeLookup,
  fakeNet,
  type Item,
  post,
  quiet,
  send,
  signIn,
  testApp,
  testAppWithDb,
} from "./helpers";

type Counts = { imported: number; skipped_duplicates: number; invalid: number };
type Exported = Item & {
  is_archived: boolean;
  created_at: number;
  updated_at: number;
};

const importFile = (app: App, auth: Record<string, string>, body: string) =>
  app.request("/api/bookmarks/import", {
    method: "POST",
    headers: { ...auth, "content-type": "text/html" },
    body,
  });

const exportJson = async (app: App, auth: Record<string, string>) => {
  const res = await send(app, auth, "GET", "/api/bookmarks/export");
  expect(res.status).toBe(200);
  return ((await res.json()) as { bookmarks: Exported[] }).bookmarks;
};

const byUrl = (list: Exported[]) =>
  Object.fromEntries(
    list.map((b) => [b.url, b.tags.map((t) => t.name).sort()]),
  );

// The shape a Firefox export has, with its root folders and odd <p> tags.
const FIREFOX = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks Menu</H1>
<DL><p>
    <DT><A HREF="https://menu.example/#top" ADD_DATE="1700000000" TAGS="Read Later, news">Menu item</A>
    <DT><H3 ADD_DATE="1700000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Toolbar</H3>
    <DL><p>
        <DT><A HREF="https://bar.example/" ADD_DATE="1700000100">Bar item</A>
        <DT><H3>Dev</H3>
        <DL><p>
            <DT><A HREF="https://hono.dev/" ADD_DATE="1700000200">Hono</A>
            <DD>A description
            <DT><H3>Bun &amp; Co</H3>
            <DL><p>
                <DT><A HREF="https://bun.sh/">  </A>
            </DL><p>
        </DL><p>
        <DT><A HREF="https://after.example/">After Dev</A>
    </DL><p>
    <DT><H3 UNFILED_BOOKMARKS_FOLDER="true">Other Bookmarks</H3>
    <DL><p>
        <DT><A HREF="javascript:alert(1)">JS</A>
        <DT><A HREF="place:sort=8">Place</A>
        <DT><A HREF="https://user:pw@secret.example/">Password</A>
        <DT><A>No link</A>
        <DT><A HREF="https://hono.dev/">Hono again</A>
    </DL><p>
</DL>`;

describe("import", () => {
  test("a browser file: folders become tags, ADD_DATE becomes created_at, bad links are counted", async () => {
    const fetch = fakeFetch();
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);

    const res = await importFile(app, auth, FIREFOX);
    expect(res.status).toBe(200);
    expect((await res.json()) as Counts).toEqual({
      imported: 5,
      skipped_duplicates: 1, // Hono, twice in the file
      invalid: 4, // javascript:, place:, a password, no HREF
    });
    expect(fetch.calls).toEqual([]); // import never fetches a page

    const list = await exportJson(app, auth);
    expect(byUrl(list)).toEqual({
      "https://menu.example/": ["news", "read later"],
      "https://bar.example/": [], // root folders are not tags
      "https://hono.dev/": ["dev"],
      "https://bun.sh/": ["bun & co", "dev"],
      "https://after.example/": [],
    });
    const get = (url: string) => list.find((b) => b.url === url);
    expect(get("https://hono.dev/")?.title).toBe("Hono"); // the first one wins
    expect(get("https://bun.sh/")?.title).toBe("bun.sh"); // blank title → hostname
    expect(get("https://menu.example/")?.created_at).toBe(1_700_000_000_000);
    expect(get("https://hono.dev/")?.created_at).toBe(1_700_000_200_000);
    const now = Date.now();
    expect(get("https://bun.sh/")?.created_at).toBeGreaterThan(now - 60_000);
  });

  test("a URL already saved is skipped, not a 409, and keeps its title and tags", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await post(app, auth, { url: "https://a.com", title: "Mine", tags: ["keep"] });

    const res = await importFile(
      app,
      auth,
      `<DL><DT><H3>New</H3><DL><DT><A HREF="https://a.com">Theirs</A><DT><A HREF="https://b.com">B</A></DL></DL>`,
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as Counts).toEqual({
      imported: 1,
      skipped_duplicates: 1,
      invalid: 0,
    });
    const a = (await exportJson(app, auth)).find((b) => b.url === "https://a.com/");
    expect(a?.title).toBe("Mine");
    expect(a?.tags.map((t) => t.name)).toEqual(["keep"]);
  });

  test("tags: at most 10, long names cut to 32, a tag used before is reused", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await post(app, auth, { url: "https://first.com", title: "F", tags: ["t1"] });
    const tagAttr = Array.from({ length: 12 }, (_, i) => `T${i + 1}`).join(",");
    const long = `${"a".repeat(31)} bcd`;

    await importFile(
      app,
      auth,
      `<DL><DT><A HREF="https://many.com" TAGS="${tagAttr}">Many</A><DT><A HREF="https://long.com" TAGS="${long}">Long</A></DL>`,
    );
    const list = await exportJson(app, auth);
    const many = list.find((b) => b.url === "https://many.com/");
    expect(many?.tags).toHaveLength(10);
    const long32 = list.find((b) => b.url === "https://long.com/");
    expect(long32?.tags.map((t) => t.name)).toEqual(["a".repeat(31)]);

    const tagsRes = await send(app, auth, "GET", "/api/tags");
    const all = (await tagsRes.json()) as { tags: { name: string }[] };
    expect(all.tags.filter((t) => t.name === "t1")).toHaveLength(1);
  });

  test("a URL over 2048 characters is invalid; a title over 300 is cut without splitting an emoji", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const longUrl = `https://l.com/${"p".repeat(2100)}`;
    const title = `${"t".repeat(299)}😀 and more`; // the emoji starts at 299
    const res = await importFile(
      app,
      auth,
      `<DL><DT><A HREF="${longUrl}">L</A><DT><A HREF="https://t.com">${title}</A></DL>`,
    );
    expect((await res.json()) as Counts).toEqual({
      imported: 1,
      skipped_duplicates: 0,
      invalid: 1,
    });
    const [saved] = await exportJson(app, auth);
    expect(saved?.title).toBe("t".repeat(299));
  });

  test("ADD_DATE of 0 falls back to the import time", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await importFile(app, auth, `<DL><DT><A HREF="https://z.com" ADD_DATE="0">Z</A></DL>`);
    const [saved] = await exportJson(app, auth);
    expect(saved?.created_at).toBeGreaterThan(Date.now() - 60_000);
  });

  test("600 distinct tags in one file are all saved and linked", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const links = Array.from(
      { length: 600 },
      (_, i) => `<DT><A HREF="https://t${i}.com" TAGS="tag${i}">T</A>`,
    ).join("");
    await importFile(app, auth, `<DL>${links}</DL>`);
    const list = await exportJson(app, auth);
    expect(list).toHaveLength(600);
    for (const b of list) {
      expect(b.tags.map((t) => t.name)).toEqual([`tag${b.url.slice(9, -5)}`]);
    }
  });

  test("a tag with a comma comes back from an HTML export as two tags", async () => {
    const app = testApp();
    const from = await signIn(app);
    await post(app, from, { url: "https://c.com", title: "C", tags: ["c, d"] });
    const html = await (
      await send(app, from, "GET", "/api/bookmarks/export?format=html")
    ).text();
    const to = await signIn(app);
    await importFile(app, to, html);
    expect(byUrl(await exportJson(app, to))).toEqual({
      "https://c.com/": ["c", "d"],
    });
  });

  test("files built to be slow still import in a few seconds", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const attrs = Array.from({ length: 20_000 }, (_, i) => `a${i}`).join(" ");
    const files = [
      // deep folders, and links nested in links
      `<DL>${"<DT><H3>f</H3><DL><DT><A HREF=http://a.io/x>t</A>".repeat(9_000)}${'<a href="http://n.io/">'.repeat(9_000)}`,
      // deep open tags, then close tags that match nothing
      `${"<p><dt>".repeat(40_000)}${"</zz>".repeat(40_000)}<a href="http://z.io/">z</a>`,
      // thousands of attributes on one link and one folder
      `<DL><DT><H3 ${attrs}>f</H3><DL><DT><A HREF=http://m.io/ ${attrs}>x</A></DL></DL>`,
    ];
    const start = performance.now();
    for (const file of files) {
      const res = await importFile(app, auth, file);
      expect(res.status).toBe(200);
    }
    expect(performance.now() - start).toBeLessThan(3000);
    expect(byUrl(await exportJson(app, auth))).toEqual({
      "http://a.io/x": ["f"],
      "http://n.io/": ["f"],
      "http://z.io/": [],
      "http://m.io/": ["f"],
    });
  });

  test("a file with more than 20,000 links is a 400 and saves nothing", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    const links = Array.from(
      { length: 20_001 },
      (_, i) => `<DT><A HREF="https://s${i}.io/">S</A>`,
    ).join("");
    const res = await importFile(app, auth, `<DL>${links}</DL>`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    expect(await exportJson(app, auth)).toEqual([]);
    log.mockRestore();
  });

  test("a tag cut to 32 characters never splits an emoji", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const name = `${"a".repeat(31)}😀`;
    await importFile(
      app,
      auth,
      `<DL><DT><H3>${name}</H3><DL><DT><A HREF="https://x.com" TAGS="b${name}">X</A></DL></DL>`,
    );
    expect(byUrl(await exportJson(app, auth))).toEqual({
      "https://x.com/": ["a".repeat(31), `b${"a".repeat(31)}`],
    });
    const tagsRes = await send(app, auth, "GET", "/api/tags");
    const all = (await tagsRes.json()) as { tags: { name: string }[] };
    expect(all.tags).toHaveLength(2); // nothing left over unused
  });

  test("a folder's description line keeps the folder's tag", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await importFile(
      app,
      auth,
      `<DL><DT><H3>Recipes</H3>\n<DD>Things to cook\n<DL><p><DT><A HREF="https://r.com">R</A></DL></DL>`,
    );
    expect(byUrl(await exportJson(app, auth))).toEqual({
      "https://r.com/": ["recipes"],
    });
  });

  test("reads files the way a browser does: stray quotes, entities, unquoted values, a lone <", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const file = [
      `<DL><DT><A HREF=https://a.com/it's>A</A>`, // a quote inside an unquoted value
      `<DT><A HREF="https://b.com/" x"y>B</A>`, // a quote inside an attribute name
      `<DT><A HREF = 'https://c.com/' ICON="data:image/png;base64,AA==" TAGS=one>It&#39;s &#x2014; &lt;c&gt;</A>`,
      `<DT><A HREF="https://d.com/">a < b</A>`,
      `<DT><A HREF="http://">no host</A>`,
      "</DL>",
    ].join("\n");
    const res = await importFile(app, auth, file);
    expect((await res.json()) as Counts).toEqual({
      imported: 4,
      skipped_duplicates: 0,
      invalid: 1, // http:// has no host
    });
    const titles = Object.fromEntries(
      (await exportJson(app, auth)).map((b) => [b.url, b.title]),
    );
    expect(titles).toEqual({
      "https://a.com/it's": "A",
      "https://b.com/": "B",
      "https://c.com/": "It's — <c>",
      "https://d.com/": "a < b",
    });
  });

  test("a value whose quote never closes ends the file there, as in a browser", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const res = await importFile(
      app,
      auth,
      `<DL><DT><A HREF="https://kept.com/">K</A><DT><A HREF="https://lost.com/>L</A><DT><A HREF=https://also-lost.com>X</A>`,
    );
    expect(((await res.json()) as Counts).imported).toBe(1);
    expect((await exportJson(app, auth)).map((b) => b.url)).toEqual([
      "https://kept.com/",
    ]);
  });

  test("comments end where a browser ends them", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const file = [
      `<DL><!--><DT><A HREF="https://a.com/">A</A>`,
      `<!---><DT><A HREF="https://b.com/">B</A>`,
      `<!-- x --!><DT><A HREF="https://c.com/">C &AMP; &Amp; </ gone> &#0;</A>`,
      `<!-- y --><DT><A\u00a0HREF="https://d.com/">D</A></DL>`,
    ].join("\n");
    await importFile(app, auth, file);
    const titles = Object.fromEntries(
      (await exportJson(app, auth)).map((b) => [b.url, b.title]),
    );
    expect(titles).toEqual({
      "https://a.com/": "A",
      "https://b.com/": "B",
      "https://c.com/": "C & &Amp; \ufffd",
      // "<A\u00a0HREF…" is an unknown tag to a browser, not a link
    });
  });

  test("an odd ADD_DATE falls back to the import time", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const future = Math.floor(Date.now() / 1000) + 10 * 86_400;
    await importFile(
      app,
      auth,
      `<DL><DT><A HREF="https://f.com" ADD_DATE="${future}">F</A><DT><A HREF="https://n.com" ADD_DATE="soon">N</A></DL>`,
    );
    const now = Date.now();
    for (const b of await exportJson(app, auth)) {
      expect(b.created_at).toBeGreaterThan(now - 60_000);
      expect(b.created_at).toBeLessThanOrEqual(now);
    }
  });

  test("a file that is not a bookmark file imports nothing", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const res = await importFile(app, auth, "just some text");
    expect(res.status).toBe(200);
    expect((await res.json()) as Counts).toEqual({
      imported: 0,
      skipped_duplicates: 0,
      invalid: 0,
    });
  });

  test("needs a token", async () => {
    const log = quiet();
    const app = testApp();
    const res = await importFile(app, {}, FIREFOX);
    expect(res.status).toBe(401);
    log.mockRestore();
  });

  test("a 1 MB file is accepted, a file over 5 MB is 413, and other routes stay at 64 KB", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);

    const links = Array.from(
      { length: 8000 },
      (_, i) => `<DT><A HREF="https://site${i}.example/page">Site ${i} ${"x".repeat(60)}</A>`,
    ).join("\n");
    const big = `<DL>${links}</DL>`;
    expect(big.length).toBeGreaterThan(64 * 1024 * 10);
    const ok = await importFile(app, auth, big);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Counts).imported).toBe(8000);

    const tooBig = await importFile(app, auth, "x".repeat(5 * 1024 * 1024 + 1));
    expect(tooBig.status).toBe(413);
    expect(((await tooBig.json()) as { code: string }).code).toBe(
      "payload_too_large",
    );

    const small = await post(app, auth, {
      url: "https://e.com",
      title: "x".repeat(70_000),
    });
    expect(small.status).toBe(413);
    log.mockRestore();
  });

  test("allows 5 imports per user per minute", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    for (let i = 0; i < 5; i++) {
      expect((await importFile(app, auth, "<DL></DL>")).status).toBe(200);
    }
    const sixth = await importFile(app, auth, "<DL></DL>");
    expect(sixth.status).toBe(429);
    const other = await signIn(app);
    expect((await importFile(app, other, "<DL></DL>")).status).toBe(200);
    log.mockRestore();
  });

  test("imports into the caller's account only", async () => {
    const app = testApp();
    const a = await signIn(app);
    const b = await signIn(app);
    await importFile(app, a, `<DL><DT><A HREF="https://a-only.com">A</A></DL>`);
    expect(await exportJson(app, b)).toEqual([]);
    expect(await exportJson(app, a)).toHaveLength(1);
  });
});

describe("export", () => {
  test("JSON has every bookmark with tags, archived ones too", async () => {
    const app = testApp();
    const auth = await signIn(app);
    const other = await signIn(app);
    await post(app, other, { url: "https://not-mine.com", title: "X" });
    const one = (await (
      await post(app, auth, { url: "https://one.com", title: "One", tags: ["a"] })
    ).json()) as { bookmark: Item };
    await post(app, auth, { url: "https://two.com", title: "Two" });
    await send(app, auth, "PATCH", `/api/bookmarks/${one.bookmark.id}`, {
      is_archived: true,
    });

    const res = await send(app, auth, "GET", "/api/bookmarks/export?format=json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("bookmarks.json");
    const { bookmarks } = (await res.json()) as { bookmarks: Exported[] };
    expect(bookmarks.map((b) => b.url).sort()).toEqual([
      "https://one.com/",
      "https://two.com/",
    ]);
    const archived = bookmarks.find((b) => b.url === "https://one.com/");
    expect(archived?.is_archived).toBe(true);
    expect(archived?.tags.map((t) => t.name)).toEqual(["a"]);
  });

  test("HTML is a Netscape bookmark file with escaped text", async () => {
    const app = testApp();
    const auth = await signIn(app);
    await post(app, auth, {
      url: "https://q.com/?a=1&b=2",
      title: 'He said "<hi>" & left',
      tags: ["r & d"],
    });
    const res = await send(app, auth, "GET", "/api/bookmarks/export?format=html");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-disposition")).toContain("bookmarks.html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await res.text();
    expect(body.startsWith("<!DOCTYPE NETSCAPE-Bookmark-file-1>")).toBe(true);
    expect(body).toContain('HREF="https://q.com/?a=1&amp;b=2"');
    expect(body).toContain('TAGS="r &amp; d"');
    expect(body).toContain("He said &quot;&lt;hi&gt;&quot; &amp; left</A>");
    expect(body).not.toContain("<hi>");
  });

  test("more bookmarks than SQLite takes in one query still export", async () => {
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    const me = (await (await send(app, auth, "GET", "/api/auth/me")).json()) as {
      id: string;
    };
    const now = new Date();
    db.transaction((tx) => {
      for (let i = 0; i < 250_001; i += 5000) {
        const rows = Array.from({ length: Math.min(5000, 250_001 - i) }, (_, j) => ({
          userId: me.id,
          url: `https://b${i + j}.com/`,
          title: "B",
          createdAt: now,
          updatedAt: now,
        }));
        tx.insert(bookmarks).values(rows).run();
      }
    });
    const res = await send(app, auth, "GET", "/api/bookmarks/export");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { bookmarks: Exported[] }).bookmarks).toHaveLength(250_001);
  }, 30_000);

  test("a bad format is a 400", async () => {
    const log = quiet();
    const app = testApp();
    const auth = await signIn(app);
    const res = await send(app, auth, "GET", "/api/bookmarks/export?format=csv");
    expect(res.status).toBe(400);
    log.mockRestore();
  });

  test("HTML round-trips: export, import into a new account, same URLs, titles and tags", async () => {
    const app = testApp(fakeNet({ lookup: fakeLookup() }));
    const from = await signIn(app);
    await importFile(app, from, FIREFOX);
    await post(app, from, { url: "https://x.com", title: "Tagged", tags: ["one", "two"] });

    const html = await (
      await send(app, from, "GET", "/api/bookmarks/export?format=html")
    ).text();
    const to = await signIn(app);
    const res = await importFile(app, to, html);
    const before = await exportJson(app, from);
    expect((await res.json()) as Counts).toEqual({
      imported: before.length,
      skipped_duplicates: 0,
      invalid: 0,
    });

    const after = await exportJson(app, to);
    expect(byUrl(after)).toEqual(byUrl(before));
    const summary = (list: Exported[]) =>
      list.map((b) => [b.url, b.title, Math.floor(b.created_at / 1000)]).sort();
    expect(summary(after)).toEqual(summary(before));
  });
});
