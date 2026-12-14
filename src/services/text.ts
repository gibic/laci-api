const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Cuts to at most `max` UTF-16 units without splitting a character as the
// reader sees it: a surrogate pair, a flag, a skin tone, a ZWJ family emoji
// or a letter with its accents. Only the first max + 2 units are segmented:
// a boundary depends on what comes before it and on the one code point after
// it, which can take two units.
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = 0;
  for (const { index, segment } of graphemes.segment(s.slice(0, max + 2))) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  if (end > 0) return s.slice(0, end);
  // The first character alone is longer than max (a letter under hundreds of
  // accents): cut by units instead, so the result is never empty, still
  // without leaving half of a surrogate pair.
  const out = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}
