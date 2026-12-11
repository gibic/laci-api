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

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return true; // not an IP at all: refuse
  return blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

const notAllowed = () => new AppError("url_not_allowed", "URL not allowed");

// Throws url_not_allowed unless the URL is http(s) and every address it
// resolves to is public. Runs before the first request and before each redirect.
export async function assertUrlAllowed(
  raw: string,
  net: NetDeps,
): Promise<URL> {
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
    return url;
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
  if (addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
    throw notAllowed();
  }
  return url;
}

const MAX_REDIRECTS = 5;

// fetch with redirect: 'manual', checking every hop with assertUrlAllowed.
// Returns the final response and the URL it came from.
export async function safeFetch(
  raw: string,
  net: NetDeps,
  init: RequestInit,
): Promise<{ res: Response; url: URL }> {
  let url = await assertUrlAllowed(raw, net);
  for (let hop = 0; ; hop++) {
    const res = await net.fetch(url.href, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || location === null) {
      return { res, url };
    }
    await res.body?.cancel();
    if (hop === MAX_REDIRECTS) throw new Error("Too many redirects");
    url = await assertUrlAllowed(new URL(location, url).href, net);
  }
}
