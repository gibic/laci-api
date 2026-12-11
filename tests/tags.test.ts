import { describe, expect, test } from "bun:test";
import { testApp, signIn, post, quiet } from "./helpers";

describe("tags", () => {
  test("GET /api/tags: counts, sorted by name, only your own", async () => {
    const app = testApp();
    const a = await signIn(app);
    const b = await signIn(app);
    await post(app, a, { url: "https://1.com", title: "1", tags: ["b", "a"] });
    await post(app, a, { url: "https://2.com", title: "2", tags: ["a"] });
    await post(app, b, { url: "https://3.com", title: "3", tags: ["z", "a"] });
    const res = await app.request("/api/tags", { headers: a });
    const { tags } = (await res.json()) as {
      tags: { name: string; count: number }[];
    };
    expect(tags.map(({ name, count }) => ({ name, count }))).toEqual([
      { name: "a", count: 2 },
      { name: "b", count: 1 },
    ]);
  });

  test("GET /api/tags without a token → 401", async () => {
    const log = quiet();
    const res = await testApp().request("/api/tags");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });
});
