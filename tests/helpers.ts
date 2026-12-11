import type { NetDeps } from "../src/services/ssrf";

type Address = { address: string; family: number };

// ---------- fake network ----------

// A fake DNS: names not in the table resolve to a public address.
export function fakeLookup(
  table: Record<string, string[]> = {},
): NetDeps["lookup"] {
  return async (hostname) => {
    const ips = table[hostname] ?? ["93.184.215.14"];
    return ips.map(
      (address): Address => ({
        address,
        family: address.includes(":") ? 6 : 4,
      }),
    );
  };
}

type FakeAnswer =
  | Response
  | ((init: RequestInit) => Response | Promise<Response>);

// A fake fetch that answers by exact URL. Anything else is a test bug, so it throws.
// A Response body can be read once: use a function to answer the same URL twice.
// `calls` records every URL that was requested, in order.
export function fakeFetch(routes: Record<string, FakeAnswer> = {}) {
  const calls: string[] = [];
  const fetch: NetDeps["fetch"] = async (input, init) => {
    calls.push(input);
    const answer = routes[input];
    if (!answer) throw new Error(`fakeFetch: no route for ${input}`);
    return typeof answer === "function" ? answer(init) : answer;
  };
  return Object.assign(fetch, { calls });
}

export function fakeNet(parts: Partial<NetDeps> = {}): NetDeps {
  return {
    fetch: parts.fetch ?? fakeFetch(),
    lookup: parts.lookup ?? fakeLookup(),
  };
}

export const html = (body: string, contentType = "text/html; charset=utf-8") =>
  new Response(body, { status: 200, headers: { "content-type": contentType } });

export const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });
