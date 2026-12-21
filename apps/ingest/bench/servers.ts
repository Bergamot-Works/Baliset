import { once } from "node:events"
import type { AddressInfo } from "node:net"

import { createAdaptorServer } from "@hono/node-server"
import Fastify from "fastify"
import { Hono } from "hono"
import { z } from "zod"

import { EventInput } from "@baliset/schema"

// The same handler on both frameworks, each with its own JSON body parser and
// default options. Neither logs.

const Batch = z.strictObject({ events: z.array(EventInput).min(1) })

function handleBatch(body: unknown) {
  const result = Batch.safeParse(body)

  return result.success
    ? ({ body: { accepted: result.data.events.length }, status: 200 } as const)
    : ({ body: { error: "invalid batch" }, status: 400 } as const)
}

async function startFastify() {
  const app = Fastify({ logger: false })

  app.post("/batch", async (request, reply) => {
    const { body, status } = handleBatch(request.body)

    return reply.code(status).send(body)
  })

  await app.listen({ host: "127.0.0.1", port: 0 })

  return {
    close: () => app.close(),
    port: (app.server.address() as AddressInfo).port,
  }
}

async function startHono() {
  const app = new Hono()

  app.post("/batch", async (c) => {
    const { body, status } = handleBatch(await c.req.json())

    return c.json(body, status)
  })

  const server = createAdaptorServer({ fetch: app.fetch })

  server.listen(0, "127.0.0.1")
  await once(server, "listening")

  return {
    close: async () => {
      server.close()
      await once(server, "close")
    },
    port: (server.address() as AddressInfo).port,
  }
}

export const servers = { fastify: startFastify, hono: startHono }

export type Framework = keyof typeof servers

export const frameworks = Object.keys(servers) as Framework[]
