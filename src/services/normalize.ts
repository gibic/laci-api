export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}

// " News  Today " → "news today"
export function normalizeTag(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}
