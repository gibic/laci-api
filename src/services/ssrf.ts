import { BlockList, isIP } from "node:net";
import { AppError } from "../errors";

// The two network functions the app uses. index.ts passes the real ones,
// tests pass fakes, so no test ever touches the network.
export type NetDeps = {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  lookup: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");
// ::ffff:127.0.0.1 and friends: BlockList checks them against the IPv4 rules.
// These forms carry an IPv4 address that BlockList does not check, so a
// gateway or tunnel could reach an internal IPv4 host through them.
blocked.addSubnet("::", 96, "ipv6"); // IPv4-compatible: [::127.0.0.1] → ::7f00:1
blocked.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64 well-known prefix
blocked.addSubnet("64:ff9b:1::", 48, "ipv6"); // NAT64 local-use prefix
blocked.addSubnet("2002::", 16, "ipv6"); // 6to4
blocked.addSubnet("2001::", 32, "ipv6"); // Teredo
// IPv4-translated (SIIT): [::ffff:0:127.0.0.1] → ::ffff:0:7f00:1. Not the same
// as IPv4-mapped ::ffff:127.0.0.1, which is checked against the IPv4 rules above.
blocked.addSubnet("::ffff:0:0:0", 96, "ipv6");
blocked.addSubnet("fec0::", 10, "ipv6"); // site-local: deprecated, still routed on some networks

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return true; // not an IP at all: refuse
  return blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

const notAllowed = () => new AppError("url_not_allowed", "URL not allowed");

// Throws url_not_allowed unless the URL is http(s) and every address it
// resolves to is public. Runs before the first request and before each redirect.
// Returns the URL and one checked address, so the caller can connect to exactly that.
export type AllowedUrl = { url: URL; ip: string };

export async function assertUrlAllowed(
  raw: string,
  net: NetDeps,
): Promise<AllowedUrl> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw notAllowed();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw notAllowed();
  if (url.username || url.password) throw notAllowed();

  // new URL() keeps the brackets of an IPv6 host: [::1]
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(host)) {
    if (isBlockedIp(host)) throw notAllowed();
    return { url, ip: host };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    !host.includes(".")
  ) {
    throw notAllowed();
  }

  let addresses: { address: string }[];
  try {
    addresses = await net.lookup(host);
  } catch {
    throw notAllowed(); // a name that doesn't resolve can't be fetched anyway
  }
  const first = addresses[0];
  if (!first || addresses.some((a) => isBlockedIp(a.address))) {
    throw notAllowed();
  }
  return { url, ip: first.address };
}

const MAX_REDIRECTS = 5;

// fetch with redirect: 'manual'. The first hop is what assertUrlAllowed returned;
// every redirect is checked again. Returns the final response and the URL it came from.
export async function safeFetch(
  start: AllowedUrl,
  net: NetDeps,
  init: RequestInit,
): Promise<{ res: Response; url: URL }> {
  let { url, ip } = start;
  for (let hop = 0; ; hop++) {
    // http: connect to the checked IP, else fetch's own DNS lookup could answer
    // 127.0.0.1 the second time (DNS rebinding). https is covered by the
    // certificate check: an internal server has no certificate for the attacker's name.
    let target = url.href;
    const headers = new Headers(init.headers);
    if (url.protocol === "http:") {
      const pinned = new URL(url);
      pinned.hostname = ip.includes(":") ? `[${ip}]` : ip;
      target = pinned.href;
      headers.set("Host", url.host);
    }
    const res = await net.fetch(target, { ...init, headers, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || location === null) {
      return { res, url };
    }
    await res.body?.cancel();
    if (hop === MAX_REDIRECTS) throw new Error("Too many redirects");
    ({ url, ip } = await assertUrlAllowed(new URL(location, url).href, net));
  }
}
