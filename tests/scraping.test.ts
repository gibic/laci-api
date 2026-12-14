import { describe, expect, test } from "bun:test";
import type { NetDeps } from "../src/services/ssrf";
import { testAppWithDb, testApp, signIn, post, send, quiet, type App, type Item, fakeFetch, fakeLookup, fakeNet, html, redirect } from "./helpers";

// Private, local and unresolvable URLs are saved but never fetched: the SSRF
// check runs right before a fetch, not on save.
const blockedNet = () => {
  const fetch = fakeFetch();
  const looked: string[] = [];
  const table = fakeLookup({
    "internal.test": ["10.0.0.5"],
    "mixed.test": ["93.184.215.14", "10.0.0.5"], // one private address is enough
    "compat.test": ["::a00:5"],
    "nat64.test": ["64:ff9b::a9fe:a9fe"], // 169.254.169.254
    "nat64-local.test": ["64:ff9b:1::a00:5"],
    "6to4.test": ["2002:a00:5::1"],
    "teredo.test": ["2001:0:4136:e378:8000:63bf:3fff:fdd2"],
    "siit.test": ["::ffff:0:a9fe:a9fe"], // 169.254.169.254
    "sitelocal.test": ["fec0::1"],
  });
  const lookup: NetDeps["lookup"] = (host) => {
    looked.push(host);
    return host === "nxdomain.test"
      ? Promise.reject(new Error("ENOTFOUND"))
      : table(host);
  };
  return { net: fakeNet({ fetch, lookup }), fetch, looked };
};

const BLOCKED: [url: string, hostname: string][] = [
  ["http://127.0.0.1", "127.0.0.1"],
  ["http://2130706433", "127.0.0.1"],
  ["http://[::ffff:127.0.0.1]", "[::ffff:7f00:1]"],
  ["http://169.254.169.254/latest/meta-data", "169.254.169.254"],
  ["http://localhost:3000", "localhost"],
  ["http://printer.local", "printer.local"],
  ["http://internal.test", "internal.test"],
  ["http://mixed.test", "mixed.test"],
  ["http://nxdomain.test", "nxdomain.test"],
  ["http://[fc00::1]", "[fc00::1]"],
  ["http://[fe80::1]", "[fe80::1]"],
  // IPv6 forms that carry an IPv4 address
  ["http://[::127.0.0.1]", "[::7f00:1]"], // IPv4-compatible
  ["http://[64:ff9b::7f00:1]", "[64:ff9b::7f00:1]"], // NAT64
  ["http://[64:ff9b:1::a00:5]", "[64:ff9b:1::a00:5]"], // NAT64 local-use
  ["http://[2002:7f00:1::]", "[2002:7f00:1::]"], // 6to4
  ["http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]", "[2001:0:4136:e378:8000:63bf:3fff:fdd2]"], // Teredo
  ["http://compat.test", "compat.test"],
  ["http://nat64.test", "nat64.test"],
  ["http://nat64-local.test", "nat64-local.test"],
  ["http://6to4.test", "6to4.test"],
  ["http://teredo.test", "teredo.test"],
  ["http://[::ffff:0:127.0.0.1]", "[::ffff:0:7f00:1]"], // IPv4-translated (SIIT)
  ["http://[fec0::1]", "[fec0::1]"], // site-local
  ["http://siit.test", "siit.test"],
  ["http://sitelocal.test", "sitelocal.test"],
];

describe("blocked URLs", () => {
  test.each(BLOCKED)("%s with no title → 201, hostname title, never fetched", async (url, hostname) => {
    const { net, fetch } = blockedNet();
    const { app, db } = testAppWithDb(net);
    const res = await post(app, await signIn(app), { url });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { bookmark: Item }).bookmark.title).toBe(hostname);
    expect(fetch.calls).toEqual([]);
    expect(db.$client.query("select count(*) as n from bookmarks").get()).toEqual({ n: 1 });
  });

  test.each(BLOCKED)("%s with a title → 201, no DNS lookup, never fetched", async (url) => {
    const { net, fetch, looked } = blockedNet();
    const app = testApp(net);
    const res = await post(app, await signIn(app), { url, title: "Mine" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { bookmark: Item }).bookmark.title).toBe("Mine");
    expect(looked).toEqual([]);
    expect(fetch.calls).toEqual([]);
  });

  test("a public URL with a title → saved with no DNS lookup and no fetch", async () => {
    const { net, fetch, looked } = blockedNet();
    const app = testApp(net);
    const res = await post(app, await signIn(app), { url: "https://example.com", title: "E" });
    expect(res.status).toBe(201);
    expect(looked).toEqual([]);
    expect(fetch.calls).toEqual([]);
  });

  test.each([
    ["not-a-url", undefined, "validation_failed"],
    ["ftp://example.com", undefined, "validation_failed"],
    ["http://user:pass@example.com", undefined, "url_not_allowed"],
    ["http://user:pass@example.com", "Mine", "url_not_allowed"],
    ["http://user@localhost", "Mine", "url_not_allowed"],
  ])("%s (title %s) → 400 %s, nothing saved, no DNS lookup", async (url, title, code) => {
    const log = quiet();
    const { net, fetch, looked } = blockedNet();
    const { app, db } = testAppWithDb(net);
    const res = await post(app, await signIn(app), { url, title });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(looked).toEqual([]);
    expect(fetch.calls).toEqual([]);
    expect(db.$client.query("select count(*) as n from bookmarks").get()).toEqual({ n: 0 });
    log.mockRestore();
  });

  test("a blocked URL with no title still counts toward the title-fetch limit", async () => {
    const log = quiet();
    const { net } = blockedNet();
    const app = testApp(net);
    const auth = await signIn(app);
    for (let i = 0; i < 30; i++)
      expect((await post(app, auth, { url: `http://localhost/${i}` })).status).toBe(201);
    const res = await post(app, auth, { url: "http://localhost/30" });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    log.mockRestore();
  });
});

describe("scraping", () => {
  // Saves the URL without a title and returns the title the server picked.
  const titleFor = async (net: NetDeps, url: string) => {
    const app = testApp(net);
    const res = await post(app, await signIn(app), { url });
    expect(res.status).toBe(201);
    return ((await res.json()) as { bookmark: Item }).bookmark.title;
  };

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

  test.each([
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://nat64.test/",
    "http://[::ffff:0:a9fe:a9fe]/", // IPv4-translated (SIIT)
  ])("a redirect to an IPv6 form of an internal IPv4 address (%s) is never followed; title falls back to the hostname", async (location) => {
    const fetch = fakeFetch({ "https://example.com/": redirect(location) });
    const lookup = fakeLookup({ "nat64.test": ["64:ff9b::a9fe:a9fe"] });
    const app = testApp(fakeNet({ fetch, lookup }));
    const auth = await signIn(app);
    const res = await post(app, auth, { url: "https://example.com" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { bookmark: Item }).bookmark.title).toBe(
      "example.com",
    );
    expect(fetch.calls).toEqual(["https://example.com/"]);
  });

  test.each([
    ["http://[::ffff:8.8.8.8]/", "http://[::ffff:808:808]/"], // IPv4-mapped public
    ["http://[2001:4860:4860::8888]/", "http://[2001:4860:4860::8888]/"], // global IPv6
    ["http://mapped-public.test/", "http://[::ffff:808:808]/"],
  ])("a public address (%s) is still fetched", async (url, fetched) => {
    const fetch = fakeFetch({ [fetched]: html("<title>Public</title>") });
    const lookup = fakeLookup({ "mapped-public.test": ["::ffff:8.8.8.8"] });
    expect(await titleFor(fakeNet({ fetch, lookup }), url)).toBe("Public");
    expect(fetch.calls).toEqual([fetched]);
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

  test("og:title beats twitter:title beats <title>", async () => {
    const og = '<meta property="og:title" content="OG">';
    const tw = '<meta name="twitter:title" content="TW">';
    const fetch = fakeFetch({
      "https://a.com/": html(`<head><title>T</title>${tw}${og}</head>`),
      "https://b.com/": html(`<head><title>T</title>${tw}</head>`),
      "https://c.com/": html("<head><title>T</title></head>"),
    });
    const net = fakeNet({ fetch });
    expect(await titleFor(net, "https://a.com")).toBe("OG");
    expect(await titleFor(net, "https://b.com")).toBe("TW");
    expect(await titleFor(net, "https://c.com")).toBe("T");
  });

  test("the charset comes from Content-Type, else from <meta charset>", async () => {
    // "Café" in windows-1252: é is the single byte 0xE9, not valid UTF-8
    const bytes = (prefix: string) =>
      new Uint8Array([...new TextEncoder().encode(`${prefix}<title>Caf`), 0xe9, ...new TextEncoder().encode("</title>")]);
    const fetch = fakeFetch({
      "https://header.com/": new Response(bytes(""), {
        headers: { "content-type": "text/html; charset=windows-1252" },
      }),
      "https://meta.com/": new Response(bytes('<meta charset="windows-1252">'), {
        headers: { "content-type": "text/html" },
      }),
    });
    const net = fakeNet({ fetch });
    expect(await titleFor(net, "https://header.com")).toBe("Café");
    expect(await titleFor(net, "https://meta.com")).toBe("Café");
  });

  test("a 404 page falls back to the hostname", async () => {
    const fetch = fakeFetch({
      "https://gone.com/": new Response("<title>Not Found</title>", {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
    });
    expect(await titleFor(fakeNet({ fetch }), "https://gone.com")).toBe("gone.com");
  });

  test("a redirect to a public URL is followed", async () => {
    const fetch = fakeFetch({
      "https://old.com/": redirect("https://new.com/page"),
      "https://new.com/page": html("<title>New</title>"),
    });
    expect(await titleFor(fakeNet({ fetch }), "https://old.com")).toBe("New");
    expect(fetch.calls).toEqual(["https://old.com/", "https://new.com/page"]);
  });

  test("http:// connects to the checked IP with the real Host, on every hop (no DNS rebinding)", async () => {
    const hosts: (string | null)[] = [];
    const answer = (res: Response) => (init: RequestInit) => {
      hosts.push(new Headers(init.headers).get("host"));
      return res;
    };
    const fetch = fakeFetch({
      "http://93.184.215.14:8080/a": answer(redirect("http://next.test/b")),
      "http://[2606:2800::1]/b": answer(html("<title>Pinned</title>")),
    });
    const lookup = fakeLookup({ "next.test": ["2606:2800::1"] });
    const net = fakeNet({ fetch, lookup });
    expect(await titleFor(net, "http://rebind.test:8080/a")).toBe("Pinned");
    expect(hosts).toEqual(["rebind.test:8080", "next.test"]);
  });

  test("one DNS lookup per host: the first hop reuses the route's check", async () => {
    const looked: string[] = [];
    const table = fakeLookup();
    const lookup: NetDeps["lookup"] = (host) => {
      looked.push(host);
      return table(host);
    };
    const fetch = fakeFetch({
      "https://one.com/": redirect("https://two.com/"),
      "https://two.com/": html("<title>Two</title>"),
    });
    expect(await titleFor(fakeNet({ fetch, lookup }), "https://one.com")).toBe("Two");
    expect(looked).toEqual(["one.com", "two.com"]);
  });

  test("saving a saved URL again → 409 without fetching the page", async () => {
    const fetch = fakeFetch({ "https://dup.com/": () => html("<title>D</title>") });
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);
    expect((await post(app, auth, { url: "https://dup.com" })).status).toBe(201);
    const res = await post(app, auth, { url: "https://dup.com/#again" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "bookmark_exists" });
    expect(fetch.calls).toEqual(["https://dup.com/"]); // the first save only
  });

  test("6 redirects in a row → gives up, title falls back to the hostname", async () => {
    const routes: Record<string, Response> = {};
    for (let i = 0; i < 6; i++)
      routes[`https://loop.com/${i}`] = redirect(`https://loop.com/${i + 1}`);
    routes["https://loop.com/6"] = html("<title>Too far</title>");
    const fetch = fakeFetch(routes);
    expect(await titleFor(fakeNet({ fetch }), "https://loop.com/0")).toBe("loop.com");
    expect(fetch.calls).toHaveLength(6); // the 6th Location is never fetched
  });

  test("a URL over 2048 chars after percent-encoding → 400 validation_failed", async () => {
    const log = quiet();
    const app = testApp();
    const url = `https://e.com/${"é".repeat(400)}`; // 414 chars in, 2414 after é → %C3%A9
    const res = await post(app, await signIn(app), { url, title: "T" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    log.mockRestore();
  });
});

describe("rich metadata", () => {
  type Meta = Pick<Item, "title" | "description" | "image_url" | "favicon_url">;
  const pick = ({ title, description, image_url, favicon_url }: Item): Meta =>
    ({ title, description, image_url, favicon_url });

  // Saves the URL without a title and returns the four page fields.
  const metaFor = async (net: NetDeps, url: string) => {
    const app = testApp(net);
    const res = await post(app, await signIn(app), { url });
    expect(res.status).toBe(201);
    return pick(((await res.json()) as { bookmark: Item }).bookmark);
  };
  const page = (url: string, head: string) => fakeNet({ fetch: fakeFetch({ [url]: html(`<head>${head}</head>`) }) });

  test("reads description, image and icon; og beats twitter beats the plain tag", async () => {
    const head = `
      <meta name="description" content="Plain">
      <meta name="twitter:description" content="TW  desc">
      <meta property="og:description" content="  OG
        desc ">
      <meta name="twitter:image" content="/tw.png">
      <meta property="og:image" content="https://cdn.example.com/og.png">
      <link rel="apple-touch-icon" href="/touch.png">
      <link rel="shortcut icon" href="/static/fav.ico">
      <link rel="icon" href="/second.png">`;
    expect(await metaFor(page("https://a.com/", head), "https://a.com")).toEqual({
      title: "a.com",
      description: "OG desc",
      image_url: "https://cdn.example.com/og.png",
      favicon_url: "https://a.com/static/fav.ico",
    });
  });

  test("each fallback in order", async () => {
    const head = `<title>T</title>
      <meta name="twitter:description" content="TW">
      <meta name="twitter:image:src" content="img/x.png">
      <link rel="apple-touch-icon-precomposed" href="touch.png">`;
    expect(await metaFor(page("https://b.com/dir/page", head), "https://b.com/dir/page")).toEqual({
      title: "T",
      description: "TW",
      image_url: "https://b.com/dir/img/x.png",
      favicon_url: "https://b.com/dir/touch.png",
    });
    expect(await metaFor(page("https://c.com/", '<meta name="description" content="Plain"><meta property="og:image:url" content="//img.example.com/u.png">'), "https://c.com")).toEqual({
      title: "c.com",
      description: "Plain",
      image_url: "https://img.example.com/u.png",
      favicon_url: "https://c.com/favicon.ico",
    });
  });

  test("bad addresses are skipped and the next source tried", async () => {
    const head = `
      <meta property="og:image" content="data:image/png;base64,AAAA">
      <meta name="og:image:url" content="javascript:alert(1)">
      <meta name="twitter:image" content="https://user:pw@evil.com/x.png">
      <meta name="twitter:image:src" content="https://e.com/${"a".repeat(2100)}.png">
      <link rel="icon" href="data:image/x-icon;base64,AAAA">
      <link rel="icon" href="ftp://e.com/f.ico">
      <link rel="icon" href="   ">
      <link rel="icon" href="/good.ico">`;
    const meta = await metaFor(page("https://d.com/", head), "https://d.com");
    expect(meta.image_url).toBeNull();
    expect(meta.favicon_url).toBe("https://d.com/good.ico");
  });

  test("<base href> sets where relative addresses point; a non-http base is ignored", async () => {
    const based = '<base href="https://static.example.com/assets/"><meta property="og:image" content="i.png"><link rel="icon" href="f.ico">';
    expect(await metaFor(page("https://e.com/", based), "https://e.com")).toMatchObject({
      image_url: "https://static.example.com/assets/i.png",
      favicon_url: "https://static.example.com/assets/f.ico",
    });
    const badBase = '<base href="javascript:void(0)"><meta property="og:image" content="i.png">';
    expect((await metaFor(page("https://f.com/x/", badBase), "https://f.com/x/")).image_url).toBe("https://f.com/x/i.png");
  });

  test("after a redirect, addresses and the icon fallback use the final URL", async () => {
    const fetch = fakeFetch({
      "https://old.com/": redirect("https://new.com/a/b"),
      "https://new.com/a/b": html('<head><meta property="og:image" content="pic.png"></head>'),
    });
    expect(await metaFor(fakeNet({ fetch }), "https://old.com")).toMatchObject({
      image_url: "https://new.com/a/pic.png",
      favicon_url: "https://new.com/favicon.ico",
    });
    expect(fetch.calls).toEqual(["https://old.com/", "https://new.com/a/b"]); // the image is never fetched
  });

  test("description is cut to 1000 characters without splitting an emoji; the title cut too", async () => {
    const desc = `${"d".repeat(999)}😀 tail`;
    const title = `${"t".repeat(299)}😀`;
    const meta = await metaFor(page("https://g.com/", `<title>${title}</title><meta name="description" content="${desc}">`), "https://g.com");
    expect(meta.description).toBe("d".repeat(999));
    expect(meta.title).toBe("t".repeat(299));
    const flag = await metaFor(page("https://flag.com/", `<title>${"t".repeat(297)}👨‍👩‍👧</title><meta name="description" content="${"d".repeat(998)}🇮🇩 tail">`), "https://flag.com");
    expect(flag.description).toBe("d".repeat(998)); // not a lone 🇮
    expect(flag.title).toBe("t".repeat(297)); // not 👨 and a dangling joiner
    const fits = `${"d".repeat(998)}😀`;
    expect((await metaFor(page("https://h.com/", `<meta name="description" content="${fits}">`), "https://h.com")).description).toBe(fits);
  });

  test("one character longer than the limit (a letter under 400 accents) is cut by units, never to an empty title", async () => {
    const heavy = `a${"\u0301".repeat(400)}`;
    const meta = await metaFor(page("https://acc.com/", `<title>${heavy}</title><meta name="description" content="${`b${"\u0301".repeat(1200)}`}">`), "https://acc.com");
    expect(meta.title).toBe(heavy.slice(0, 300));
    expect(meta.description).toBe(`b${"\u0301".repeat(999)}`);
  });

  test("a failed fetch leaves all three null; a save with a title has nulls and no fetch", async () => {
    const fetch = fakeFetch({ "https://down.com/": new Response("no", { status: 500 }) });
    expect(await metaFor(fakeNet({ fetch }), "https://down.com")).toEqual({
      title: "down.com", description: null, image_url: null, favicon_url: null,
    });
    const quietFetch = fakeFetch();
    const app = testApp(fakeNet({ fetch: quietFetch }));
    const res = await post(app, await signIn(app), { url: "https://typed.com", title: "Mine" });
    expect(pick(((await res.json()) as { bookmark: Item }).bookmark)).toEqual({
      title: "Mine", description: null, image_url: null, favicon_url: null,
    });
    expect(quietFetch.calls).toEqual([]);
  });

  test("a page with no tags still gets the /favicon.ico fallback; a PDF gets none", async () => {
    expect(await metaFor(page("https://bare.com/", ""), "https://bare.com")).toEqual({
      title: "bare.com", description: null, image_url: null, favicon_url: "https://bare.com/favicon.ico",
    });
    const fetch = fakeFetch({ "https://pdf.com/": html("%PDF", "application/pdf") });
    expect((await metaFor(fakeNet({ fetch }), "https://pdf.com")).favicon_url).toBeNull();
  });

  test("list, get and the JSON export carry the fields", async () => {
    const { app } = testAppWithDb(page("https://l.com/", '<meta name="description" content="D">'));
    const auth = await signIn(app);
    const saved = ((await (await post(app, auth, { url: "https://l.com" })).json()) as { bookmark: Item }).bookmark;
    const list = (await (await send(app, auth, "GET", "/api/bookmarks")).json()) as { items: Item[] };
    const one = (await (await send(app, auth, "GET", `/api/bookmarks/${saved.id}`)).json()) as { bookmark: Item };
    const exp = (await (await send(app, auth, "GET", "/api/bookmarks/export")).json()) as { bookmarks: Item[] };
    for (const b of [list.items[0], one.bookmark, exp.bookmarks[0]])
      expect(pick(b as Item)).toEqual({ title: "l.com", description: "D", image_url: null, favicon_url: "https://l.com/favicon.ico" });
  });
});

describe("refresh", () => {
  const refresh = (app: App, auth: Record<string, string>, id: string) =>
    send(app, auth, "POST", `/api/bookmarks/${id}/refresh`);
  const saveOne = async (app: App, auth: Record<string, string>, body: unknown) =>
    ((await (await post(app, auth, body)).json()) as { bookmark: Item }).bookmark;

  // A page whose answer can change between fetches.
  const changing = (url: string) => {
    const state = { body: "", status: 200 };
    const fetch = fakeFetch({ [url]: () => state.status === 200 ? html(state.body) : new Response("x", { status: state.status }) });
    return { state, fetch, net: fakeNet({ fetch }) };
  };

  test("fills the fields for a bookmark saved with a title; the typed title stays", async () => {
    const { state, fetch, net } = changing("https://r.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    const saved = await saveOne(app, auth, { url: "https://r.com", title: "Mine" });
    expect(fetch.calls).toEqual([]);
    state.body = '<title>Page</title><meta name="description" content="D"><meta property="og:image" content="/i.png">';
    const res = await refresh(app, auth, saved.id);
    expect(res.status).toBe(200);
    const { bookmark } = (await res.json()) as { bookmark: Item };
    expect(bookmark).toMatchObject({ title: "Mine", description: "D", image_url: "https://r.com/i.png", favicon_url: "https://r.com/favicon.ico" });
    expect(bookmark.updated_at).toBeGreaterThanOrEqual(saved.updated_at);
    expect(fetch.calls).toEqual(["https://r.com/"]);
  });

  test("replaces the hostname fallback once the page answers", async () => {
    const { state, net } = changing("https://late.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    state.status = 503;
    const saved = await saveOne(app, auth, { url: "https://late.com" });
    expect(saved.title).toBe("late.com");
    state.status = 200;
    state.body = "<title>Up now</title>";
    const { bookmark } = (await (await refresh(app, auth, saved.id)).json()) as { bookmark: Item };
    expect(bookmark.title).toBe("Up now");
  });

  test("a page with no title keeps the hostname title and still fills the fields", async () => {
    const { state, net } = changing("https://nt.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    state.status = 503;
    const saved = await saveOne(app, auth, { url: "https://nt.com" });
    state.status = 200;
    state.body = '<meta name="description" content="D">';
    const res = await refresh(app, auth, saved.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { bookmark: Item }).bookmark).toMatchObject({ title: "nt.com", description: "D" });
  });

  test("refresh never replaces the hostname with an empty title", async () => {
    const { state, net } = changing("https://acc2.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    state.status = 503;
    const saved = await saveOne(app, auth, { url: "https://acc2.com" });
    state.status = 200;
    state.body = `<title>a${"\u0301".repeat(400)}</title>`;
    const { bookmark } = (await (await refresh(app, auth, saved.id)).json()) as { bookmark: Item };
    expect(bookmark.title).toHaveLength(300);
  });

  test("a title edit made while the page is fetched is kept", async () => {
    let edit = async () => {};
    const fetch = fakeFetch({
      "https://race.com/": async () => {
        await edit();
        return html("<title>From page</title>");
      },
    });
    const app = testApp(fakeNet({ fetch }));
    const auth = await signIn(app);
    const saved = await saveOne(app, auth, { url: "https://race.com", title: "race.com" }); // still the fallback
    edit = async () => {
      expect((await send(app, auth, "PATCH", `/api/bookmarks/${saved.id}`, { title: "Edited" })).status).toBe(200);
    };
    const { bookmark } = (await (await refresh(app, auth, saved.id)).json()) as { bookmark: Item };
    expect(bookmark.title).toBe("Edited");
  });

  test("an image the page dropped is cleared", async () => {
    const { state, net } = changing("https://drop.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    state.body = '<meta property="og:image" content="/i.png"><meta name="description" content="D">';
    const saved = await saveOne(app, auth, { url: "https://drop.com" });
    expect(saved.image_url).toBe("https://drop.com/i.png");
    state.body = "<title>Plain</title>";
    const { bookmark } = (await (await refresh(app, auth, saved.id)).json()) as { bookmark: Item };
    expect(bookmark).toMatchObject({ description: null, image_url: null, favicon_url: "https://drop.com/favicon.ico" });
  });

  test("a failed refresh → 422 metadata_unavailable and nothing changes", async () => {
    const log = quiet();
    const { state, net } = changing("https://keep.com/");
    const app = testApp(net);
    const auth = await signIn(app);
    state.body = '<title>Keep</title><meta name="description" content="D">';
    const saved = await saveOne(app, auth, { url: "https://keep.com" });
    state.status = 500;
    const res = await refresh(app, auth, saved.id);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "metadata_unavailable" });
    const after = ((await (await send(app, auth, "GET", `/api/bookmarks/${saved.id}`)).json()) as { bookmark: Item }).bookmark;
    expect(after).toEqual(saved);
    log.mockRestore();
  });

  test("a private URL → 422 and is never fetched", async () => {
    const log = quiet();
    const { net, fetch } = blockedNet();
    const app = testApp(net);
    const auth = await signIn(app);
    const saved = await saveOne(app, auth, { url: "http://internal.test/x", title: "NAS" });
    const res = await refresh(app, auth, saved.id);
    expect(res.status).toBe(422);
    expect(fetch.calls).toEqual([]);
    log.mockRestore();
  });

  test("another user's bookmark or an unknown id → 404, no fetch, not counted", async () => {
    const log = quiet();
    const { state, fetch, net } = changing("https://mine.com/");
    state.body = "<title>M</title>";
    const app = testApp(net);
    const owner = await signIn(app);
    const other = await signIn(app);
    const saved = await saveOne(app, owner, { url: "https://mine.com", title: "M" });
    for (let i = 0; i < 31; i++)
      expect((await refresh(app, other, saved.id)).status).toBe(404);
    expect((await refresh(app, other, "0190e7a4-0000-7000-8000-000000000000")).status).toBe(404);
    expect(fetch.calls).toEqual([]);
    // the 404s didn't use up the other user's limit
    const own = await saveOne(app, other, { url: "https://mine.com", title: "O" });
    expect((await refresh(app, other, own.id)).status).toBe(200);
    log.mockRestore();
  });

  test("counts toward the 30 a minute title-fetch limit, with saves", async () => {
    const log = quiet();
    const { state, net } = changing("https://cnt.com/");
    state.body = "<title>C</title>";
    const app = testApp(net);
    const auth = await signIn(app);
    const saved = await saveOne(app, auth, { url: "https://cnt.com", title: "C" });
    for (let i = 0; i < 29; i++)
      expect((await refresh(app, auth, saved.id)).status).toBe(200);
    expect((await post(app, auth, { url: "https://cnt.com/other" })).status).toBe(201); // the 30th
    const res = await refresh(app, auth, saved.id);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    log.mockRestore();
  });
});
