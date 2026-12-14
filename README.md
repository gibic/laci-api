# laci-api

A bookmark API on Bun, Hono, Drizzle and SQLite. Each user saves URLs, adds
tags to them and searches them. If you save a bookmark without a title, the
server fetches the page and keeps its title, description, preview image and
icon.

## Run

```bash
bun install
JWT_SECRET=<at least 32 characters> bun run start   # applies migrations, then starts the server
```

`bun run dev` does the same and restarts when a file changes. `bun run migrate`
only applies the migrations.

Settings come from the environment or `.env`:

| Variable               | Default                 |                                                     |
| ---------------------- | ----------------------- | --------------------------------------------------- |
| `JWT_SECRET`           | (required)              | at least 32 characters                              |
| `DATABASE_URL`         | `./data/laci.db`        | SQLite file path                                    |
| `PORT`                 | `3000`                  |                                                     |
| `TRUSTED_PROXY`        | (off)                   | proxy IPs or CIDR ranges, comma-separated           |
| `TRUSTED_PROXY_HEADER` | `X-Forwarded-For`       | header that carries the client IP; needs the above  |
| `API_URL`              | `http://localhost:3000` | used only by the CLI client                         |

Login and register are limited to 10 requests a minute per client IP. Behind a
reverse proxy (Nginx, Caddy, Cloudflare) every request comes from the proxy, so
set `TRUSTED_PROXY` to the proxy's addresses, for example
`TRUSTED_PROXY=127.0.0.1,::1` when Nginx runs on the same machine. The client IP
is then read from `TRUSTED_PROXY_HEADER`, but only on connections from those
addresses, and the rightmost entry that isn't a trusted proxy is used, so a
client can't pick its own IP by sending the header. For Cloudflare, list its IP
ranges and set `TRUSTED_PROXY_HEADER=CF-Connecting-IP`. The header must hold
plain IPs; the `Forwarded` header format isn't read. Leave `TRUSTED_PROXY`
unset when clients connect to the server directly.

## API

All routes are under `/api`. Bookmark and tag routes need an
`Authorization: Bearer <token>` header, and so do the account routes after
login. Register and login return the token, which is valid for 7 days.

| Method | Path             | Body / query                                                |
| ------ | ---------------- | ----------------------------------------------------------- |
| GET    | `/health`        | checks that the database can be read                        |
| POST   | `/auth/register` | `{ email, password }` (password 8–128 characters)           |
| POST   | `/auth/login`    | `{ email, password }`                                       |
| GET    | `/auth/me`       |                                                             |
| POST   | `/auth/password` | `{ current_password, new_password }` (new 8–128 characters) |
| POST   | `/auth/logout-all` | ends every session (no body)                              |
| DELETE | `/auth/me`       | `{ password }`: deletes the account and all its bookmarks   |
| GET    | `/bookmarks`     | `?q=&tag=&archived=true\|false&limit=1-50&cursor=`          |
| POST   | `/bookmarks`     | `{ url, title?, tags? }`                                    |
| POST   | `/bookmarks/import` | a browser's bookmark file (HTML) as the raw body         |
| GET    | `/bookmarks/export` | `?format=json\|html` (default `json`)                    |
| GET    | `/bookmarks/:id` |                                                             |
| POST   | `/bookmarks/:id/refresh` | reads the saved page again (no body)                |
| PATCH  | `/bookmarks/:id` | `{ title?, is_archived?, tags? }` (`tags` replaces the set) |
| DELETE | `/bookmarks/:id` |                                                             |
| GET    | `/tags`          | your tags, each with its bookmark count                     |

- **List:** `q` matches the title or the URL. Results are newest first. When
  more results exist, the response's `next_cursor` is the `cursor` for the
  next page.
- **URLs** are stored in a normalized form, so `HTTPS://Example.com:443/a#x`
  and `https://example.com/a` count as the same bookmark. Saving a URL a
  second time returns 409.
- **Tags** are case-insensitive and trimmed. A bookmark can have at most 10.
  When no bookmark uses a tag anymore, the tag is deleted.
- **Title fetch:** any http or https URL can be saved, including private,
  local and unresolvable ones such as `http://localhost:3000`; only a URL with
  a user name or password is refused. Sending a title skips the fetch and the
  DNS lookup. Without a title, the server fetches the page only when the URL
  and every redirect (at most 5) point to public addresses, checked right
  before each request. The fetch times out after 5 seconds and reads at most
  512 KB. If the URL is blocked or the fetch fails, the title falls back to
  the hostname.
- **Page details:** the same fetch fills `description` (`og:description`,
  `twitter:description` or the description tag, at most 1000 characters),
  `image_url` (`og:image` or `twitter:image`) and `favicon_url` (the icon
  link, else `/favicon.ico` on the page's final site). Image and icon
  addresses are made absolute and kept only when they are http or https; the
  server never fetches them. Each is `null` when unknown, including on
  bookmarks saved with a title or imported.
- **Refresh** fetches the saved page again with the same checks and replaces
  the three page details. The title changes only if it is still the hostname
  fallback, so a title you typed stays. If the page can't be read, it returns
  422 `metadata_unavailable` and changes nothing.
- **Import** reads the Netscape bookmark file that Chrome, Firefox, Safari and
  Edge export (`curl --data-binary @bookmarks.html -H 'Content-Type: text/html'`)
  and returns `{ imported, skipped_duplicates, invalid }`. Folder names and a
  `TAGS` attribute become tags (at most 10, cut to 32 characters). The root
  folders that Chrome and Firefox mark, such as the bookmarks bar, are not tags.
  `ADD_DATE` becomes `created_at`. Import never fetches a page. A URL already
  saved, or listed twice, is skipped and keeps what it has. Links that are not
  http or https, or have a password, count as invalid.
- **Export** returns every bookmark, archived ones too. `json` gives
  `{ bookmarks }` in the list's item shape; `html` gives a bookmark file that
  browsers and the import route read, with tags in a `TAGS` attribute. The
  HTML keeps no archived flag, and a tag with a comma comes back as two tags.
- **Account:** changing the password answers `{ token }`, a new token; it
  and log out everywhere (204) end every older token, on every device. Deleting
  the account (204) removes its bookmarks and tags too, and the email can be
  registered again. A wrong password answers 401 with "Invalid password".
- **Limits:** register and login allow 10 requests per IP per minute. Password
  checks (change password, delete account) allow 10 per user per minute. Saves
  without a title and refreshes share 30 per user per minute; imports allow 5. Request bodies are
  capped at 64 KB, except imports at 5 MB and 20,000 links.
- **Errors** look like `{ error, code, requestId }`. Every response has an
  `X-Request-Id` header, and errors are logged as JSON with the same id.

## CLI client

```bash
bun src/client.ts register|login <email> <password>   # saves the token to .bookmark-token
bun src/client.ts add <url> [tag ...]
bun src/client.ts list
bun src/client.ts me
bun src/client.ts password <current> <new>            # saves the new token
bun src/client.ts logout-all                          # ends every session and removes .bookmark-token
bun src/client.ts delete-account <password>           # deletes the account and removes .bookmark-token
```

## Develop

```bash
bun test     # tests use fakes for fetch and DNS and never touch the network
bun check    # type check
bun fmt      # format
```

Change the schema in `src/db/schema.ts`, generate a migration into `drizzle/`
with `bunx drizzle-kit generate`, and then run `bun run migrate`.
