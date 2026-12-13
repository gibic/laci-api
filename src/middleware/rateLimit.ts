import { BlockList, isIP } from "node:net";
import type { Context } from "hono";
import { defineMiddleware } from "hono/handler";
import { AppError } from "../errors";
import type { AppEnv } from "../types";

export function createRateLimiter(limit: number, windowMs: number) {
  const windows = new Map<string, { start: number; count: number }>();

  return {
    hit(key: string): void {
      const now = Date.now();
      const w = windows.get(key);
      if (!w || now - w.start >= windowMs) {
        windows.set(key, { start: now, count: 1 });
        if (windows.size > 10_000) {
          for (const [k, v] of windows) {
            if (now - v.start >= windowMs) windows.delete(k);
          }
        }
        return;
      }
      w.count++;
      if (w.count > limit) {
        const retryAfter = Math.ceil((w.start + windowMs - now) / 1000);
        throw new AppError("rate_limited", "Too many requests", {
          headers: { "Retry-After": String(retryAfter) },
        });
      }
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

export function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  const [head = "", tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [
        ...left,
        ...Array<string>(8 - left.length - right.length).fill("0"),
        ...right,
      ]
    : left;
  return `${groups.slice(0, 4).join(":")}::/64`;
}

// Proxies whose forwarded header we believe. Off by default, so a server that
// faces the internet directly can't be fooled by a forged X-Forwarded-For.
export type TrustedProxy = { proxies: BlockList; header: string };

// "10.0.0.0/8, 127.0.0.1, ::1" → BlockList. Throws on an entry that isn't an
// IP address or an address with a prefix length.
export function parseTrustedProxies(value: string): BlockList {
  const list = new BlockList();
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const [ip = "", prefix, ...rest] = entry.split("/");
    const family = isIP(ip);
    const max = family === 4 ? 32 : 128;
    const bits = prefix === undefined ? max : Number(prefix);
    if (
      family === 0 ||
      rest.length > 0 ||
      (prefix !== undefined && !/^\d+$/.test(prefix)) ||
      bits > max
    ) {
      throw new Error(`"${entry}" is not an IP address or CIDR range`);
    }
    list.addSubnet(ip, bits, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

function isTrusted(ip: string, proxies: BlockList): boolean {
  const family = isIP(ip);
  return family !== 0 && proxies.check(ip, family === 4 ? "ipv4" : "ipv6");
}

// One X-Forwarded-For entry → a bare IP, or undefined if it isn't one.
// Accepts "1.2.3.4:5678" and "[2001:db8::1]:443", which some proxies send.
function forwardedIp(raw: string): string | undefined {
  let s = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracketed?.[1]) s = bracketed[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(":"));
  return isIP(s) ? s : undefined;
}

// The client's IP as the trusted proxies saw it. The header is only read when
// the connection comes from a trusted proxy. Each proxy appends to the right,
// so walk from the right and stop at the first address that isn't a trusted
// proxy: everything left of it was written by the client and can be forged.
export function clientIp(
  socketIp: string | undefined,
  forwarded: string | undefined,
  trust: TrustedProxy | undefined,
): string | undefined {
  if (!socketIp || !trust || !forwarded || !isTrusted(socketIp, trust.proxies)) {
    return socketIp;
  }
  let ip = socketIp;
  const hops = forwarded.split(",");
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = forwardedIp(hops[i] ?? "");
    if (!hop) break; // not an IP: keep the last hop a trusted proxy reported
    ip = hop;
    if (!isTrusted(hop, trust.proxies)) break;
  }
  return ip;
}

export function ipKey(c: Context<AppEnv>, trust?: TrustedProxy): string {
  const socketIp = c.env?.server?.requestIP(c.req.raw)?.address;
  const ip = clientIp(
    socketIp,
    trust ? c.req.header(trust.header) : undefined,
    trust,
  );
  return ip ? clientKey(ip) : "unknown";
}

export const rateLimitByIp = (limiter: RateLimiter, trust?: TrustedProxy) =>
  defineMiddleware<AppEnv>(async (c, next) => {
    limiter.hit(ipKey(c, trust));
    await next();
  });
