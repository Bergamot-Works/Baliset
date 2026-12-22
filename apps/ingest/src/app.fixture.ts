// Test-only entry: the real app plus routes that fail, on a free port.
import { buildApp } from "./app"
import { loadConfig } from "./config"

const app = buildApp(loadConfig({ ...process.env, LOG_LEVEL: "trace" }))

app.post("/body", async () => ({ ok: true }))

app.get("/items/:id", async () => ({ ok: true }))

app.get("/throw", async (request) => {
  throw new Error(`${request.url}\n    at ${request.url} (evil.ts:1:1)`)
})

app.get("/throw-value", async (request) => {
  throw request.url
})

app.get("/raw-reply", async (_request, reply) => {
  reply.raw.writeHead(200)
  reply.raw.write("partial")

  return { ok: true }
})

app.get("/double-reply", (_request, reply) => {
  void reply.send({ ok: true })
  void reply.send({ ok: true })
})

app.get("/log-error", async (request) => {
  request.log.error(new Error(request.url))
  request.log.error({ err: new Error(request.url) })

  return { ok: true }
})

await app.listen({ host: "127.0.0.1", port: 0 })
