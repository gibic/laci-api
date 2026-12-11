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

export function ipKey(c: Context<AppEnv>): string {
  const ip = c.env?.server?.requestIP(c.req.raw)?.address;
  return ip ? clientKey(ip) : "unknown";
}

export const rateLimitByIp = (limiter: RateLimiter) =>
  defineMiddleware<AppEnv>(async (c, next) => {
    limiter.hit(ipKey(c));
    await next();
  });
