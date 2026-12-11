import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { SECRET, testAppWithDb, testApp, type App, signIn, quiet } from "./helpers";

const now = () => Math.floor(Date.now() / 1000);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

describe("auth", () => {
  test("register returns a token, and /me works with it", async () => {
    const app = testApp();
    const headers = { "content-type": "application/json" };
    const body = JSON.stringify({
      email: "New@Example.com",
      password: "password123",
    });
    const res = await app.request("/api/auth/register", {
      method: "POST",
      headers,
      body,
    });
    expect(res.status).toBe(201);
    const { user, token } = (await res.json()) as {
      user: { email: string };
      token: string;
    };
    expect(user.email).toBe("new@example.com");
    const me = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      email: "new@example.com",
      created_at: expect.any(Number),
    });
  });

  test("/me with the token of a deleted user → 401", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    db.$client.run("delete from users");
    const res = await app.request("/api/auth/me", { headers: auth });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });

  const authPost = (app: App, path: string, body: unknown) =>
    app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("register, login and /me return exactly these fields: never the password hash", async () => {
    const app = testApp();
    const creds = { email: "me@example.com", password: "password123" };
    const user = { id: expect.any(String), email: "me@example.com" };
    const reg = await authPost(app, "register", creds);
    expect(await reg.json()).toEqual({ user, token: expect.any(String) });
    const login = await authPost(app, "login", creds);
    const body = (await login.json()) as { user: unknown; token: string };
    expect(body).toEqual({ user, token: expect.any(String) });
    const me = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${body.token}` },
    });
    expect(await me.json()).toEqual({ ...user, created_at: expect.any(Number) });
  });

  test("the same email twice, in another case → 409 email_taken", async () => {
    const log = quiet();
    const app = testApp();
    await authPost(app, "register", { email: "dup@example.com", password: "password123" });
    const res = await authPost(app, "register", {
      email: "DUP@Example.com",
      password: "password123",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "email_taken" });
    log.mockRestore();
  });

  test.each([
    ["not-an-email", "password123"],
    ["ok@example.com", "short"],
  ])("register %s / %s → 400 validation_failed", async (email, password) => {
    const log = quiet();
    const res = await authPost(testApp(), "register", { email, password });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    log.mockRestore();
  });

  test("wrong password and unknown email give the same 401; login ignores email case", async () => {
    const log = quiet();
    const app = testApp();
    await authPost(app, "register", { email: "me@example.com", password: "password123" });
    const ok = await authPost(app, "login", {
      email: "ME@Example.com",
      password: "password123",
    });
    expect(ok.status).toBe(200);
    const bodyOf = async (res: Response) => {
      expect(res.status).toBe(401);
      const { requestId: _, ...rest } = (await res.json()) as Record<string, unknown>;
      return rest;
    };
    const wrongPassword = await bodyOf(
      await authPost(app, "login", { email: "me@example.com", password: "wrong-password" }),
    );
    const unknownEmail = await bodyOf(
      await authPost(app, "login", { email: "nobody@example.com", password: "password123" }),
    );
    expect(wrongPassword).toEqual(unknownEmail);
    log.mockRestore();
  });

  test.each([
    ["signed with another secret", () => sign({ sub: "u", exp: now() + 60 }, "another-secret-another-secret-12345", "HS256")],
    ["expired", () => sign({ sub: "u", exp: now() - 60 }, SECRET, "HS256")],
    ["without sub", () => sign({ exp: now() + 60 }, SECRET, "HS256")],
    ["not a JWT", async () => "garbage"],
    ["with alg: none", async () => `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "u", exp: now() + 60 })}.`],
    ["signed HS512 with the right secret", () => sign({ sub: "u", exp: now() + 60 }, SECRET, "HS512")],
  ])("a token %s → 401", async (_, makeToken) => {
    const log = quiet();
    const res = await testApp().request("/api/bookmarks", {
      headers: { Authorization: `Bearer ${await makeToken()}` },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });

  test("the 11th login in a minute → 429 with Retry-After", async () => {
    const log = quiet();
    const app = testApp();
    const body = JSON.stringify({
      email: "x@example.com",
      password: "wrong-password",
    });
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    };
    for (let i = 0; i < 10; i++)
      expect((await app.request("/api/auth/login", init)).status).toBe(401);
    const res = await app.request("/api/auth/login", init);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    log.mockRestore();
  });
});
