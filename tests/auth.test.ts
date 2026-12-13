import { describe, expect, test } from "bun:test";
import { decode, sign } from "hono/jwt";
import { SECRET, testAppWithDb, testApp, type App, signIn, quiet, post, send } from "./helpers";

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

describe("token revocation (token_version)", () => {
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const tokenOf = (auth: Record<string, string>) =>
    (auth.Authorization ?? "").replace("Bearer ", "");
  const userIdOf = (auth: Record<string, string>) =>
    decode(tokenOf(auth)).payload.sub as string;
  const bump = (db: ReturnType<typeof testAppWithDb>["db"], id: string) =>
    db.$client.run(
      "update users set token_version = token_version + 1 where id = ?",
      [id],
    );

  test("a deleted user's token → 401 on bookmarks and tags, not 500", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const auth = await signIn(app);
    db.$client.run("delete from users");
    const responses = [
      await post(app, auth, { url: "https://example.com/a", title: "A" }),
      await send(app, auth, "GET", "/api/bookmarks"),
      await send(app, auth, "GET", "/api/tags"),
    ];
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "unauthorized" });
    }
    log.mockRestore();
  });

  test("a version bump → every older token of that user gets 401; a new login works", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const creds = { email: "bump@example.com", password: "password123" };
    const json = { "content-type": "application/json" };
    const reg = await app.request("/api/auth/register", {
      method: "POST",
      headers: json,
      body: JSON.stringify(creds),
    });
    const { token: first } = (await reg.json()) as { token: string };
    const other = await signIn(app); // another user, not bumped
    const id = decode(first).payload.sub as string;
    expect(decode(first).payload.ver).toBe(0);

    bump(db, id);

    for (const path of ["/api/auth/me", "/api/bookmarks"]) {
      const res = await app.request(path, { headers: bearer(first) });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "unauthorized" });
    }
    expect((await send(app, other, "GET", "/api/bookmarks")).status).toBe(200);

    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers: json,
      body: JSON.stringify(creds),
    });
    const { token: fresh } = (await login.json()) as { token: string };
    expect(decode(fresh).payload.ver).toBe(1);
    expect((await app.request("/api/auth/me", { headers: bearer(fresh) })).status).toBe(200);
    log.mockRestore();
  });

  test("a token without ver counts as version 0", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const id = userIdOf(await signIn(app));
    const legacy = await sign({ sub: id, iat: now(), exp: now() + 60 }, SECRET, "HS256");
    expect((await app.request("/api/bookmarks", { headers: bearer(legacy) })).status).toBe(200);
    bump(db, id);
    expect((await app.request("/api/bookmarks", { headers: bearer(legacy) })).status).toBe(401);
    log.mockRestore();
  });

  test.each([
    ["a string", "0"],
    ["negative", -1],
    ["not a whole number", 0.5],
    ["null", null],
  ])("a correctly signed token whose ver is %s → 401", async (_, ver) => {
    const log = quiet();
    const { app } = testAppWithDb();
    const id = userIdOf(await signIn(app));
    const token = await sign({ sub: id, ver, exp: now() + 60 }, SECRET, "HS256");
    const res = await app.request("/api/bookmarks", { headers: bearer(token) });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    log.mockRestore();
  });
});
