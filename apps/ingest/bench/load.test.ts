import { once } from "node:events"
import { createServer as createHttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createServer } from "node:net"

import { describe, expect, it } from "vitest"

import { load } from "./load"

const options = { body: "{}", connections: 2, duration: 1 }

async function loadServer(server: ReturnType<typeof createServer>) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")

  try {
    const { port } = server.address() as AddressInfo

    return await load({ ...options, url: `http://127.0.0.1:${port}` })
  } finally {
    server.close()
  }
}

describe("load", () => {
  it("returns the result of a run in which every request succeeds", async () => {
    const server = createHttpServer((_request, response) => response.end("ok"))

    expect((await loadServer(server))["2xx"]).toBeGreaterThan(0)
  }, 15_000)

  it("fails when the server closes connections without replying", async () => {
    const server = createServer((socket) => {
      socket.on("error", () => {})
      socket.once("data", () => socket.end())
    })

    await expect(loadServer(server)).rejects.toThrow("0 completed requests")
  }, 15_000)

  it("fails on a response that is not 2xx", async () => {
    const server = createHttpServer((_request, response) => {
      response.statusCode = 400
      response.end()
    })

    await expect(loadServer(server)).rejects.toThrow("non-2xx")
  }, 15_000)
})
