import { describe, expect, mock, spyOn, test } from "bun:test";
import { decode, sign } from "hono/jwt";
import { SECRET, testAppWithDb, testApp, type App, signIn, quiet, post, send, fakeNet, fakeFetch, html } from "./helpers";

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

describe("account basics (M15)", () => {
  const json = { "content-type": "application/json" };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  type Db = ReturnType<typeof testAppWithDb>["db"];
  let n = 0;

  async function register(app: App) {
    const creds = { email: `acct${++n}@example.com`, password: "password123" };
    const res = await app.request("/api/auth/register", {
      method: "POST",
      headers: json,
      body: JSON.stringify(creds),
    });
    const { token, user } = (await res.json()) as {
      token: string;
      user: { id: string };
    };
    return { creds, token, id: user.id, auth: bearer(token) };
  }

  const login = (app: App, email: string, password: string) =>
    app.request("/api/auth/login", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ email, password }),
    });

  const changePassword = (app: App, auth: Record<string, string>, body: unknown) =>
    send(app, auth, "POST", "/api/auth/password", body);

  const count = (db: Db, table: string, userId: string) =>
    (
      db.$client
        .query(`select count(*) as n from ${table} where user_id = ?`)
        .get(userId) as { n: number }
    ).n;

  test("change password: new password logs in, old one doesn't; new token works, old token → 401", async () => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const res = await changePassword(app, u.auth, {
      current_password: "password123",
      new_password: "new-password-456",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string };
    expect(Object.keys(body)).toEqual(["token"]);
    expect(decode(body.token).payload.ver).toBe(1);

    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(401);
    expect((await app.request("/api/auth/me", { headers: bearer(body.token) })).status).toBe(200);
    expect((await login(app, u.creds.email, "password123")).status).toBe(401);
    expect((await login(app, u.creds.email, "new-password-456")).status).toBe(200);
    log.mockRestore();
  });

  test("change password with the wrong current password → 401, nothing changes", async () => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const res = await changePassword(app, u.auth, {
      current_password: "wrong-password",
      new_password: "new-password-456",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized", error: "Invalid password" });
    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(200);
    expect((await login(app, u.creds.email, "password123")).status).toBe(200);
    log.mockRestore();
  });

  test.each([
    ["7 characters", "x".repeat(7)],
    ["129 characters", "x".repeat(129)],
  ])("change password to %s → 400", async (_, next) => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const res = await changePassword(app, u.auth, {
      current_password: "password123",
      new_password: next,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
    expect((await login(app, u.creds.email, "password123")).status).toBe(200);
    log.mockRestore();
  });

  test.each([
    ["POST", "/api/auth/password", { current_password: "password123", new_password: "new-password-456" }],
    ["POST", "/api/auth/logout-all", undefined],
    ["DELETE", "/api/auth/me", { password: "password123" }],
  ])("%s %s without a token → 401 ErrorBody", async (method, path, body) => {
    const log = quiet();
    const app = testApp();
    const res = await send(app, {}, method, path, body);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: expect.any(String),
      code: "unauthorized",
      requestId: expect.any(String),
    });
    log.mockRestore();
  });

  test("log out everywhere → 204; every older token gets 401; a new login works", async () => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const second = bearer(
      ((await (await login(app, u.creds.email, "password123")).json()) as { token: string }).token,
    );
    const other = await signIn(app);

    const res = await send(app, u.auth, "POST", "/api/auth/logout-all");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    for (const auth of [u.auth, second]) {
      expect((await app.request("/api/auth/me", { headers: auth })).status).toBe(401);
    }
    expect((await send(app, u.auth, "POST", "/api/auth/logout-all")).status).toBe(401);
    expect((await app.request("/api/auth/me", { headers: other })).status).toBe(200);
    const fresh = (await (await login(app, u.creds.email, "password123")).json()) as { token: string };
    expect(decode(fresh.token).payload.ver).toBe(1);
    expect((await app.request("/api/auth/me", { headers: bearer(fresh.token) })).status).toBe(200);
    log.mockRestore();
  });

  test("delete account → 204; their rows are gone, another user's stay; token 401; email free again", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const u = await register(app);
    const other = await register(app);
    for (const who of [u, other]) {
      await post(app, who.auth, { url: "https://x.com", title: "X", tags: ["a", "b"] });
    }
    const links = () =>
      (db.$client.query("select count(*) as n from bookmark_tags").get() as { n: number }).n;
    expect(links()).toBe(4);

    const res = await send(app, u.auth, "DELETE", "/api/auth/me", { password: "password123" });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    expect(db.$client.query("select count(*) as n from users where id = ?").get(u.id)).toEqual({ n: 0 });
    expect(count(db, "bookmarks", u.id)).toBe(0);
    expect(count(db, "tags", u.id)).toBe(0);
    expect(links()).toBe(2);
    expect(count(db, "bookmarks", other.id)).toBe(1);
    expect(count(db, "tags", other.id)).toBe(2);

    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(401);
    expect((await login(app, u.creds.email, "password123")).status).toBe(401);
    const again = await app.request("/api/auth/register", {
      method: "POST",
      headers: json,
      body: JSON.stringify(u.creds),
    });
    expect(again.status).toBe(201);
    log.mockRestore();
  });

  test("delete account with the wrong password → 401, nothing is deleted", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const u = await register(app);
    await post(app, u.auth, { url: "https://x.com", title: "X", tags: ["a"] });
    const res = await send(app, u.auth, "DELETE", "/api/auth/me", { password: "wrong-password" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized", error: "Invalid password" });
    expect(count(db, "bookmarks", u.id)).toBe(1);
    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(200);
    log.mockRestore();
  });

  test("delete account without a password → 400", async () => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const res = await send(app, u.auth, "DELETE", "/api/auth/me", {});
    expect(res.status).toBe(400);
    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(200);
    log.mockRestore();
  });

  test("the 11th password check in a minute → 429 with Retry-After, shared by both routes", async () => {
    const log = quiet();
    const app = testApp();
    const u = await register(app);
    const other = await register(app);
    for (let i = 0; i < 5; i++) {
      expect((await changePassword(app, u.auth, { current_password: "nope", new_password: "new-password-456" })).status).toBe(401);
      expect((await send(app, u.auth, "DELETE", "/api/auth/me", { password: "nope" })).status).toBe(401);
    }
    const res = await send(app, u.auth, "DELETE", "/api/auth/me", { password: "password123" });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await app.request("/api/auth/me", { headers: u.auth })).status).toBe(200);
    // Another user has their own count.
    expect((await send(app, other.auth, "DELETE", "/api/auth/me", { password: "password123" })).status).toBe(204);
    log.mockRestore();
  });

  test("change password whose body arrives after the account is deleted → 401, nothing written", async () => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const u = await register(app);
    const payload = JSON.stringify({ current_password: "password123", new_password: "new-password-456" });
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        stream = c;
      },
    });
    // With a Content-Length the body is read after requireAuth, so the user can go in between.
    const pending = app.request("/api/auth/password", {
      method: "POST",
      headers: { ...u.auth, ...json, "content-length": String(payload.length) },
      body,
      duplex: "half",
    } as RequestInit);
    await Bun.sleep(20);
    const del = await send(app, u.auth, "DELETE", "/api/auth/me", { password: "password123" });
    expect(del.status).toBe(204);
    stream.enqueue(new TextEncoder().encode(payload));
    stream.close();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    expect((db.$client.query("select count(*) as n from users").get() as { n: number }).n).toBe(0);
    log.mockRestore();
  });

  test("a save without a title that finishes after the account is deleted → 401, not 500", async () => {
    const log = quiet();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const fetch = fakeFetch({
      "https://slow.example/": async () => {
        await held;
        return html("<title>Slow</title>");
      },
    });
    const { app, db } = testAppWithDb(fakeNet({ fetch }));
    const u = await register(app);
    const save = post(app, u.auth, { url: "https://slow.example/" });
    while (fetch.calls.length === 0) await Bun.sleep(1);
    const del = await send(app, u.auth, "DELETE", "/api/auth/me", { password: "password123" });
    expect(del.status).toBe(204);
    release();
    const res = await save;
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
    expect((db.$client.query("select count(*) as n from bookmarks").get() as { n: number }).n).toBe(0);
    log.mockRestore();
  });

  test.each([
    ["change password", "POST", "/api/auth/password", { current_password: "password123", new_password: "new-password-456" }],
    ["delete account", "DELETE", "/api/auth/me", { password: "password123" }],
  ])("a version bump during the password check → %s answers 401 and changes nothing", async (_, method, path, body) => {
    const log = quiet();
    const { app, db } = testAppWithDb();
    const u = await register(app);
    const verify = Bun.password.verify;
    // Like a log out everywhere landing while the password is checked.
    spyOn(Bun.password, "verify").mockImplementation(async (password, hash) => {
      db.$client.run("update users set token_version = token_version + 1 where id = ?", [u.id]);
      return verify(password, hash);
    });
    try {
      const res = await send(app, u.auth, method, path, body);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "unauthorized" });
    } finally {
      mock.restore();
      log.mockRestore();
    }
    const row = db.$client
      .query("select token_version as v from users where id = ?")
      .get(u.id) as { v: number } | null;
    expect(row).toEqual({ v: 1 }); // only the simulated bump
    expect((await login(app, u.creds.email, "password123")).status).toBe(200);
  });
});
