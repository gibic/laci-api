import { describe, expect, test } from "bun:test";
import type { NetDeps } from "../src/services/ssrf";
import { testAppWithDb, testApp, signIn, post, quiet, type Item, fakeFetch, fakeLookup, fakeNet, html, redirect } from "./helpers";

describe("blocked URLs", () => {
  test.each([
    ["not-a-url", "validation_failed"],
    ["ftp://example.com", "validation_failed"],
    ["http://127.0.0.1", "url_not_allowed"],
    ["http://2130706433", "url_not_allowed"],
    ["http://[::ffff:127.0.0.1]", "url_not_allowed"],
    ["http://169.254.169.254/latest/meta-data", "url_not_allowed"],
    ["http://localhost:3000", "url_not_allowed"],
    ["http://internal.test", "url_not_allowed"],
    ["http://user:pass@example.com", "url_not_allowed"],
    ["http://mixed.test", "url_not_allowed"],
    ["http://nxdomain.test", "url_not_allowed"],
    ["http://[fc00::1]", "url_not_allowed"],
    ["http://[fe80::1]", "url_not_allowed"],
    // IPv6 forms that carry an IPv4 address
    ["http://[::127.0.0.1]", "url_not_allowed"], // IPv4-compatible, ::7f00:1
    ["http://[64:ff9b::7f00:1]", "url_not_allowed"], // NAT64
    ["http://[64:ff9b:1::a00:5]", "url_not_allowed"], // NAT64 local-use
    ["http://[2002:7f00:1::]", "url_not_allowed"], // 6to4
    ["http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]", "url_not_allowed"], // Teredo
    ["http://compat.test", "url_not_allowed"],
    ["http://nat64.test", "url_not_allowed"],
    ["http://nat64-local.test", "url_not_allowed"],
    ["http://6to4.test", "url_not_allowed"],
    ["http://teredo.test", "url_not_allowed"],
    ["http://[::ffff:0:127.0.0.1]", "url_not_allowed"], // IPv4-translated (SIIT), ::ffff:0:7f00:1
    ["http://[fec0::1]", "url_not_allowed"], // site-local
    ["http://siit.test", "url_not_allowed"],
    ["http://sitelocal.test", "url_not_allowed"],
  ])("%s → 400 %s, nothing saved", async (url, code) => {
    const log = quiet();
    const fetch = fakeFetch();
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
    const lookup: NetDeps["lookup"] = (host) =>
      host === "nxdomain.test"
        ? Promise.reject(new Error("ENOTFOUND"))
        : table(host);
    const { app, db } = testAppWithDb(fakeNet({ fetch, lookup }));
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
