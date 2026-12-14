import { rm, writeFile } from "node:fs/promises";
import { hc } from "hono/client";
import type { AppType } from "./app";

const BASE_URL = process.env.API_URL ?? "http://localhost:3000";
const TOKEN_FILE = ".bookmark-token"; // listed in .gitignore

async function readToken(): Promise<string | undefined> {
  const file = Bun.file(TOKEN_FILE);
  return (await file.exists()) ? (await file.text()).trim() : undefined;
}

// Prints the error body and stops the CLI.
async function fail(res: {
  status: number;
  text(): Promise<string>;
}): Promise<never> {
  console.error(`Error ${res.status}: ${await res.text()}`);
  process.exit(1);
}

const token = await readToken();
const client = hc<AppType>(BASE_URL, {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
});

async function saveToken(token: string, email: string): Promise<void> {
  await writeFile(TOKEN_FILE, token, { mode: 0o600 }); // only you can read it
  console.log(`Logged in as ${email}`);
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "register": {
    const [email = "", password = ""] = args;
    const res = await client.api.auth.register.$post({
      json: { email, password },
    });
    if (res.status !== 201) await fail(res);
    const body = await res.json();
    await saveToken(body.token, body.user.email);
    break;
  }
  case "login": {
    const [email = "", password = ""] = args;
    const res = await client.api.auth.login.$post({
      json: { email, password },
    });
    if (res.status !== 200) await fail(res);
    const body = await res.json();
    await saveToken(body.token, body.user.email);
    break;
  }
  case "me": {
    const res = await client.api.auth.me.$get();
    if (res.status !== 200) await fail(res);
    const me = await res.json();
    console.log(
      `${me.email} (id ${me.id}, since ${new Date(me.created_at).toISOString()})`,
    );
    break;
  }
  case "password": {
    const [current = "", next = ""] = args;
    const res = await client.api.auth.password.$post({
      json: { current_password: current, new_password: next },
    });
    if (res.status !== 200) await fail(res);
    const body = await res.json();
    await writeFile(TOKEN_FILE, body.token, { mode: 0o600 });
    console.log("Password changed; other devices are logged out");
    break;
  }
  case "logout-all": {
    const res = await client.api.auth["logout-all"].$post();
    if (res.status !== 204) await fail(res);
    await rm(TOKEN_FILE, { force: true });
    console.log("Logged out everywhere");
    break;
  }
  case "delete-account": {
    const [password = ""] = args;
    const res = await client.api.auth.me.$delete({ json: { password } });
    if (res.status !== 204) await fail(res);
    await rm(TOKEN_FILE, { force: true });
    console.log("Account deleted");
    break;
  }
  case "add": {
    const [url = "", ...tagArgs] = args;
    const res = await client.api.bookmarks.$post({
      json: { url, tags: tagArgs },
    });
    if (res.status !== 201) await fail(res);
    const { bookmark } = await res.json();
    console.log(`Saved ${bookmark.id}: ${bookmark.title}`);
    break;
  }
  case "list": {
    const res = await client.api.bookmarks.$get({ query: {} });
    if (res.status !== 200) await fail(res);
    const { items } = await res.json();
    for (const b of items) {
      const tagNames = b.tags.map((t) => t.name).join(", ");
      console.log(
        `${b.id}  ${b.title}  ${b.url}${tagNames ? `  [${tagNames}]` : ""}`,
      );
    }
    break;
  }
  default:
    console.log("Usage: bun src/client.ts register|login <email> <password>");
    console.log("       bun src/client.ts add <url> [tag ...]");
    console.log("       bun src/client.ts me");
    console.log("       bun src/client.ts password <current> <new>");
    console.log("       bun src/client.ts logout-all");
    console.log("       bun src/client.ts delete-account <password>");
    console.log("       bun src/client.ts list");
}
