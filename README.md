# laci-api

To install dependencies:

```bash
bun install
```

To run (applies database migrations, then starts the server):

```bash
JWT_SECRET=<at least 32 characters> bun run start
```

Settings, from the environment or `.env`:

- `JWT_SECRET` (required): at least 32 characters.
- `DATABASE_URL`: SQLite file path. Default `./data/laci.db`.
- `PORT`: default `3000`.

Use `bun run dev` to restart on file changes. Run the tests with `bun test`.

CLI client: `bun src/client.ts` (no arguments shows the commands).

To type check:

```bash
bun check
```

Run `bun fmt` to format the code.

This project was created using `bun init` in bun v1.4.5. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
