import { parseHTML } from "linkedom";
import type { NetDeps } from "./ssrf";
import { assertUrlAllowed, safeFetch } from "./ssrf";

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

// Checks the URL, fetches the page (redirects SSRF-checked too) and returns its
// title, or null when anything fails: blocked or unresolvable URL, blocked
// redirect, timeout, non-2xx, not HTML. The check runs here, right before the
// fetch, so no caller can fetch a saved link without it: a public name can
// point to a private address later.
export async function scrapeTitle(
  rawUrl: string,
  net: NetDeps,
  timeoutMs = 5000,
): Promise<string | null> {
  try {
    const allowed = await assertUrlAllowed(rawUrl, net);
    const { res } = await safeFetch(allowed, net, {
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
    const title =
      clean(meta("og:title")) ||
      clean(meta("twitter:title")) ||
      clean(document.querySelector("title")?.textContent);
    return title ? title.slice(0, 300) : null;
  } catch {
    return null;
  }
}
