# laci-api

A bookmark REST API: Bun + Hono + Drizzle on `bun:sqlite`, with zod for input. See README.md for routes and settings.

## Commands

- `bun run dev`: migrate, then serve with restart on change. `bun run start` does the same without restarts.
- `bun test`: all tests. `bun test tests/scraping.test.ts` runs one file.
- `bun check`: type check. Run it and `bun test` before saying a change works.
- `bun fmt`: format.
- `bun run migrate`: apply `drizzle/` migrations and normalize stored URLs.
- After editing `src/db/schema.ts`, run `bunx drizzle-kit generate` and commit the new SQL file in `drizzle/`. Never edit an applied migration.

Use Bun, not Node: `bun`/`bunx`, `bun:sqlite`, `Bun.password`, `Bun.file`. Bun loads `.env` itself, so don't add dotenv. Don't add express, better-sqlite3, jest or vitest.

## Layout

- `src/index.ts`: entry. Loads env, creates the DB, passes real `fetch` and DNS `lookup` to `createApp`.
- `src/app.ts`: `createApp(deps)` wires middleware, routes, `onError` and `notFound`. `AppType` feeds the typed client in `src/client.ts`.
- `src/routes/`: `auth`, `bookmarks`, `tags`. Each one is a Hono sub-app built from `AppDeps` (`src/types.ts`).
- `src/services/`: `normalize` (URL, email, tag), `ssrf` (URL checks, `safeFetch`), `metadata` (page title scraping).
- `src/db/`: `schema.ts`, `createDb` (sets the foreign_keys, WAL and busy_timeout pragmas), `migrate.ts`.
- `src/errors.ts`: `AppError` codes → HTTP status. `toAppError` maps SQLite unique errors to 409 codes.
- `tests/helpers.ts`: `testApp`, `testAppWithDb`, `signIn`, `post`, `send`, `fakeNet`, `fakeFetch`, `fakeLookup`, `html`, `redirect`, `quiet`.

## Rules

- **Errors:** throw `new AppError(code, message)`. A new error code goes in `ErrorStatus`. Every error response is `{ error, code, requestId }`. Never return raw error text or SQL to the client.
- **Input:** validate with `validate(target, zodSchema)` from `src/middleware/validator.ts`. Normalize inside the schema (`.transform(normalizeUrl)`, `normalizeTag`), so handlers only see clean values.
- **Ownership:** every bookmark or tag query filters on `userId` from `c.get("userId")`. A row owned by someone else returns 404, never 403.
- **Transactions:** `bun:sqlite` is synchronous. Use `db.transaction((tx) => …)` with no `await` inside. Do slow async work (DNS, page fetch) before the transaction.
- **Uniqueness:** unique indexes on `(user_id, url)`, `(user_id, name)` and `email` are the real guard. An early check is fine for speed, but keep relying on the index for races.
- **Tags:** after a change that can leave a tag unused, call `deleteOrphanTags(tx, userId)`.
- **Outbound HTTP:** only through `assertUrlAllowed` + `safeFetch` in `src/services/ssrf.ts`. Never call `fetch` on a user-supplied URL directly. `safeFetch` pins `http://` requests to the checked IP and re-checks every redirect.
- **Network in tests:** code reaches the network only through `deps.net` (`NetDeps`). Tests pass `fakeNet()` and never touch the real network or DNS.
- **Rate limits:** `createRateLimiter` keeps its counters in process memory, so they only hold while one server process runs. Limiters are created inside `createApp`, so each test app starts empty.
- **JSON shape:** responses use snake_case and Unix milliseconds (`created_at`, `is_archived`).

## Tests

Use `bun:test`. Test through HTTP with `app.request(...)` via the helpers, not by calling handlers directly. A bug fix or a new branch gets one test that fails without the fix. Use `testAppWithDb` when the test has to inspect or change rows directly (`db.$client.run(...)`).
