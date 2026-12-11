import { Hono } from "hono";

const app = new Hono()

app.get('/health', (c) => c.json({ ok: true }))

Bun.serve({ port: 3000, fetch: app.fetch })
console.log('Listening on http://localhost:3000')