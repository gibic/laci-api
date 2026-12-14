import { parseHTML } from "linkedom";
import type { NetDeps } from "./ssrf";
import { assertUrlAllowed, safeFetch } from "./ssrf";
import { cut } from "./text";

const MAX_BYTES = 512 * 1024;
const HTML_TYPES = ["text/html", "application/xhtml+xml"];

// Reads at most `limit` bytes, then cancels the stream. Never trusts Content-Length.
async function readCapped(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = limit - size;
    chunks.push(value.length > room ? value.subarray(0, room) : value);
    size += Math.min(value.length, room);
    if (size >= limit) {
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

// Content-Type charset, then <meta charset> in the first 1 KB, then UTF-8.
function decode(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder().decode(bytes.subarray(0, 1024));
  const label =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    "utf-8";
  try {
    // bun-types only lists a few labels; any label the runtime doesn't know throws.
    return new TextDecoder(label as "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

const clean = (s: string | null | undefined): string =>
  (s ?? "").replace(/\s+/g, " ").trim();

const MAX_TITLE = 300;
const MAX_DESCRIPTION = 1000;
const MAX_URL = 2048;

export type PageMetadata = {
  title: string | null;
  description: string | null;
  image_url: string | null;
  favicon_url: string | null;
};

// An address from the page, made absolute. Kept only when it is http(s), has
// no user name or password and fits; the server stores it and never fetches it.
function absoluteUrl(raw: string | null | undefined, base: URL): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return url.href.length <= MAX_URL ? url.href : null;
}

// The first value that gives a usable address, or null.
const firstUrl = (raws: (string | null | undefined)[], base: URL) => {
  for (const raw of raws) {
    const url = absoluteUrl(raw, base);
    if (url) return url;
  }
  return null;
};

// Checks the URL, fetches the page (redirects SSRF-checked too) and returns
// what it says about itself, or null when anything fails: blocked or
// unresolvable URL, blocked redirect, timeout, non-2xx, not HTML. The check
// runs here, right before the fetch, so no caller can fetch a saved link
// without it: a public name can point to a private address later.
export async function scrapeMetadata(
  rawUrl: string,
  net: NetDeps,
  timeoutMs = 5000,
): Promise<PageMetadata | null> {
  try {
    const allowed = await assertUrlAllowed(rawUrl, net);
    const { res, url: finalUrl } = await safeFetch(allowed, net, {
      signal: AbortSignal.timeout(timeoutMs), // one timeout for every hop and the body
      headers: {
        "User-Agent": "BookmarkBot/1.0",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !HTML_TYPES.some((t) => type.toLowerCase().startsWith(t))) {
      await res.body?.cancel();
      return null;
    }
    const { document } = parseHTML(
      decode(await readCapped(res, MAX_BYTES), type),
    );
    const meta = (key: string) =>
      document
        .querySelector(`meta[property="${key}"], meta[name="${key}"]`)
        ?.getAttribute("content");
    const first = (...keys: string[]) => {
      for (const key of keys) {
        const value = clean(meta(key));
        if (value) return value;
      }
      return "";
    };

    const title =
      first("og:title", "twitter:title") ||
      clean(document.querySelector("title")?.textContent);
    const description = first(
      "og:description",
      "twitter:description",
      "description",
    );

    // Relative addresses resolve against <base href> when it is http(s),
    // else against the URL the page was finally read from.
    const baseHref = absoluteUrl(
      document.querySelector("base[href]")?.getAttribute("href"),
      finalUrl,
    );
    const base = baseHref ? new URL(baseHref) : finalUrl;

    const imageUrl = firstUrl(
      ["og:image", "og:image:url", "twitter:image", "twitter:image:src"].map(
        meta,
      ),
      base,
    );

    const icons: string[] = [];
    const touchIcons: string[] = [];
    for (const link of document.querySelectorAll("link[rel][href]")) {
      const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
      const href = link.getAttribute("href") ?? "";
      if (rel.includes("icon")) icons.push(href);
      else if (
        rel.includes("apple-touch-icon") ||
        rel.includes("apple-touch-icon-precomposed")
      )
        touchIcons.push(href);
    }
    const faviconUrl =
      firstUrl([...icons, ...touchIcons], base) ??
      new URL("/favicon.ico", finalUrl.origin).href;

    return {
      title: cut(title, MAX_TITLE).trimEnd() || null,
      description: cut(description, MAX_DESCRIPTION).trimEnd() || null,
      image_url: imageUrl,
      favicon_url: faviconUrl,
    };
  } catch {
    return null;
  }
}
