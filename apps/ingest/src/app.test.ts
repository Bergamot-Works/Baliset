import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { connect } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { buildApp } from "./app"
import { loadConfig } from "./config"
import { UNREACHABLE_STORES } from "./test-utils"

describe("buildApp", () => {
  const app = buildApp(
    loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" }),
  )

  afterEach(() => app.close())

  it("answers GET /health without listening", async () => {
    const response = await app.inject({ method: "GET", url: "/health" })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: "ok" })
    expect(app.server.listening).toBe(false)
  })
})

describe("request timeouts", () => {
  const config = loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" })

  it("gives a request 30 seconds to arrive", async () => {
    const app = buildApp(config)

    expect(app.server.requestTimeout).toBe(30_000)
    expect(app.server.headersTimeout).toBe(30_000)

    await app.close()
  })

  it("answers 408 and closes when a body stalls", async () => {
    const app = buildApp(config, { requestTimeoutMs: 200 })

    await app.listen({ host: "127.0.0.1", port: 0 })

    const { port } = app.server.address() as AddressInfo
    const socket = connect(port, "127.0.0.1")
    let response = ""

    socket.setEncoding("utf8").on("data", (chunk) => (response += chunk))
    socket.write(
      "POST /x HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{",
    )

    await once(socket, "close")
    await app.close()

    expect(response).toMatch(/^HTTP\/1\.1 408 /)
  }, 10_000)
})
