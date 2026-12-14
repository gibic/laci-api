import { normalizeTag, normalizeUrl } from "./normalize";

// Netscape bookmark files: what Chrome, Firefox, Safari and Edge export.
// Folders are <DT><H3>name</H3><DL>…</DL>; links are <DT><A HREF ADD_DATE TAGS>.
//
// Read with a small scanner, not a DOM parser: the format is a flat run of
// tags, and the HTML parser behind linkedom slows down by the square of the
// nesting on some files well under 5 MB. Every step here is linear.

export const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 32;
const MAX_TITLE_LENGTH = 300;
const MAX_URL_LENGTH = 2048;
const DAY_MS = 86_400_000;
const MAX_TEXT = MAX_TITLE_LENGTH * 4; // characters kept of a title or folder name

export type ImportEntry = {
  url: string; // normalized, http or https
  title: string;
  tags: string[]; // normalized, unique, at most MAX_TAGS
  createdAt: Date;
};

export type ParsedFile = { entries: ImportEntry[]; invalid: number };

// ---------- text ----------

// The references browsers write in bookmark files; other named ones stay as written.
const NAMED: Record<string, string> = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (all, ref: string) => {
    if (ref[0] !== "#") return NAMED[ref] ?? all;
    const code =
      ref[1] === "x" || ref[1] === "X"
        ? Number.parseInt(ref.slice(2), 16)
        : Number.parseInt(ref.slice(1), 10);
    // 0, surrogates and out-of-range numbers read as U+FFFD, as in a browser
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
      ? String.fromCodePoint(code)
      : "\ufffd";
  });
}

// Cut to max UTF-16 units without leaving half of a surrogate pair at the end.
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

// ---------- cleaning ----------

function cleanTag(raw: string): string {
  // Too long: cut, so the folder still groups its links.
  return normalizeTag(cut(normalizeTag(raw), MAX_TAG_LENGTH));
}

// Stops at MAX_TAGS, so a huge TAGS list or a deep folder costs no more.
function cleanTags(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      if (out.length === MAX_TAGS) return out;
      const name = cleanTag(raw);
      if (name !== "" && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

// null when the link can't be saved: not http(s), unparsable, too long, or with a password.
function cleanUrl(href: string | undefined): string | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const normalized = normalizeUrl(url.href);
  return normalized.length <= MAX_URL_LENGTH ? normalized : null;
}

function cleanTitle(raw: string, url: string): string {
  const title = cut(raw.trim().replace(/\s+/g, " "), MAX_TITLE_LENGTH).trimEnd();
  return title || new URL(url).hostname;
}

// ADD_DATE is Unix seconds. Missing, odd or in the future: the import time.
function cleanDate(raw: string | undefined, now: Date): Date {
  if (raw === undefined || !/^\d{1,12}$/.test(raw.trim())) return now;
  const ms = Number(raw.trim()) * 1000;
  if (ms <= 0 || ms > now.getTime() + DAY_MS) return now;
  return new Date(ms);
}

// ---------- scanner ----------

type Attrs = Map<string, string>;

const isSpace = (ch: string | undefined) =>
  ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\f";

type Tag = { close: boolean; name: string; attrs: Attrs };

const COMMENT_END = /--!?>/g;

// Calls onText and onTag in document order. Returns early where the HTML
// rules would make the rest a comment, a tag or a value that never ends.
function scan(
  html: string,
  onText: (text: string) => void,
  onTag: (tag: Tag) => void,
): void {
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      onText(html.slice(pos));
      return;
    }
    if (lt > pos) onText(html.slice(pos, lt));
    const next = html[lt + 1] ?? "";

    if (html.startsWith("<!--", lt)) {
      // <!--> and <!---> are empty comments; a comment also ends at --!>
      if (html.startsWith("<!-->", lt)) {
        pos = lt + 5;
        continue;
      }
      if (html.startsWith("<!--->", lt)) {
        pos = lt + 6;
        continue;
      }
      COMMENT_END.lastIndex = lt + 4;
      const end = COMMENT_END.exec(html);
      if (!end) return;
      pos = end.index + end[0].length;
      continue;
    }
    if (next === "/" && !/[a-zA-Z]/.test(html[lt + 2] ?? "")) {
      // "</>" is dropped; "</ x>" is a comment to the next >
      const end = html.indexOf(">", lt + 2);
      if (end === -1) {
        onText(html.slice(lt)); // "</" at the very end is text
        return;
      }
      pos = end + 1;
      continue;
    }
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", lt);
      if (end === -1) return;
      pos = end + 1;
      continue;
    }

    const close = next === "/";
    const nameStart = close ? lt + 2 : lt + 1;
    if (!/[a-zA-Z]/.test(html[nameStart] ?? "")) {
      onText("<"); // a lone < is text
      pos = lt + 1;
      continue;
    }
    let i = nameStart;
    while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i++;
    const name = html.slice(nameStart, i).toLowerCase();

    // Attributes as HTML reads them: a quote opens a value only right
    // after "=". Names in any case (exports write HREF, Pocket writes
    // href); the first of a name wins.
    const attrs: Attrs = new Map();
    for (;;) {
      while (isSpace(html[i]) || html[i] === "/") i++;
      if (i >= html.length) return; // the file ends inside a tag
      if (html[i] === ">") break;
      const start = i++;
      while (
        i < html.length &&
        !isSpace(html[i]) &&
        html[i] !== "/" &&
        html[i] !== ">" &&
        html[i] !== "="
      ) {
        i++;
      }
      const attrName = html.slice(start, i).toLowerCase();
      while (isSpace(html[i])) i++;
      let value = "";
      if (html[i] === "=") {
        i++;
        while (isSpace(html[i])) i++;
        const q = html[i];
        if (q === '"' || q === "'") {
          const end = html.indexOf(q, i + 1);
          if (end === -1) return; // a value that never ends
          value = html.slice(i + 1, end);
          i = end + 1;
        } else {
          const vStart = i;
          while (i < html.length && !isSpace(html[i]) && html[i] !== ">") i++;
          value = html.slice(vStart, i);
        }
      }
      if (!attrs.has(attrName)) attrs.set(attrName, decode(value));
    }
    onTag({ close, name, attrs });
    pos = i + 1;
  }
}

// Browser root folders ("Bookmarks bar", "Other bookmarks") carry one of
// these; as tags they would land on almost every bookmark.
const isRootFolder = (attrs: Attrs) =>
  attrs.has("personal_toolbar_folder") || attrs.has("unfiled_bookmarks_folder");

export function parseBookmarkFile(html: string, now = new Date()): ParsedFile {
  const entries: ImportEntry[] = [];
  let invalid = 0;

  // Tags of each open <DL>, outermost first. A <DL> takes its folder name
  // from the <H3> just before it.
  const folders: string[][] = [];
  const current = () => folders.at(-1) ?? [];
  let folder: { name: string; root: boolean } | null = null;

  let link: { attrs: Attrs; text: string } | null = null;
  let h3: { attrs: Attrs; text: string } | null = null;

  const endLink = () => {
    if (!link) return;
    const url = cleanUrl(link.attrs.get("href"));
    if (url === null) {
      invalid++;
    } else {
      entries.push({
        url,
        title: cleanTitle(decode(link.text), url),
        tags: cleanTags(current(), (link.attrs.get("tags") ?? "").split(",")),
        createdAt: cleanDate(link.attrs.get("add_date"), now),
      });
    }
    link = null;
  };
  const endH3 = () => {
    if (!h3) return;
    folder = { name: decode(h3.text), root: isRootFolder(h3.attrs) };
    h3 = null;
  };

  scan(
    html,
    (text) => {
      const into = link ?? h3;
      if (into && into.text.length < MAX_TEXT) {
        into.text += text.slice(0, MAX_TEXT - into.text.length);
      }
    },
    ({ close, name, attrs }) => {
      if (name === "a") {
        endLink(); // a link inside a link ends the first one
        endH3();
        if (!close) link = { attrs, text: "" };
      } else if (name === "h3") {
        endLink();
        endH3();
        if (!close) {
          folder = null;
          h3 = { attrs, text: "" };
        }
      } else if (name === "dl") {
        endLink();
        endH3();
        if (close) {
          folders.pop();
        } else {
          const f = folder as { name: string; root: boolean } | null;
          folders.push(f && !f.root ? cleanTags(current(), [f.name]) : current());
        }
        folder = null;
      } else if (name === "dt" || name === "dd") {
        endLink();
        endH3();
        // a new item; a <DD> may describe the folder above, so it keeps it
        if (!close && name === "dt") folder = null;
      }
      // other tags (<p>, <b>, <meta>…) don't change the structure
    },
  );
  endLink();
  return { entries, invalid };
}

// ---------- export ----------

export type ExportItem = {
  url: string;
  title: string;
  created_at: number;
  updated_at: number;
  tags: { name: string }[];
};

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// One flat list: a bookmark with two tags can't sit in two folders, so tags
// go in TAGS, the attribute Firefox writes and this API reads back.
export function toBookmarkFile(items: ExportItem[]): string {
  const lines = items.map((b) => {
    const attrs = [
      `HREF="${escapeHtml(b.url)}"`,
      `ADD_DATE="${Math.floor(b.created_at / 1000)}"`,
      `LAST_MODIFIED="${Math.floor(b.updated_at / 1000)}"`,
    ];
    if (b.tags.length > 0) {
      attrs.push(
        `TAGS="${escapeHtml(b.tags.map((t) => t.name).join(","))}"`,
      );
    }
    return `    <DT><A ${attrs.join(" ")}>${escapeHtml(b.title)}</A>`;
  });
  return [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file. -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
    ...lines,
    "</DL><p>",
    "",
  ].join("\n");
}
