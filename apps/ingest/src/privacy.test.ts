import { connect } from "node:net"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { LogLine } from "./test-utils"

import { startEntry } from "./test-utils"

const MARKER = "secret-marker"

describe("logs over a real socket at LOG_LEVEL=trace", () => {
  let service: ReturnType<typeof startEntry>
  let base: string
  let seen: number

  beforeAll(async () => {
    service = startEntry("src/app.fixture.ts")

    const line = await service.waitForLine(({ msg }) =>
      Boolean(msg?.startsWith("Server listening at ")),
    )

    base = line.msg!.replace("Server listening at ", "")
    seen = service.lines().length
  }, 30_000)

  afterAll(async () => {
    service.child.kill()
    await service.exited
  })

  /** Lines logged since the last call, once one with `msg` has arrived. */
  async function linesUntil(msg: string) {
    await service.waitForLine((line) => line.msg === msg, seen)

    const fresh = service.lines().slice(seen)

    seen += fresh.length

    return fresh
  }

  function expectPrivate(lines: LogLine[]) {
    const text = JSON.stringify(lines)

    expect(text).not.toContain(MARKER)
    expect(text).not.toContain("127.0.0.1")
    expect(text).not.toMatch(/remoteAddress|remotePort|headers|rawPacket|"url"/)
  }

  const find = (lines: LogLine[], msg: string) =>
    lines.find((line) => line.msg === msg)

  function sendRaw(payload: string) {
    const { hostname, port } = new URL(base)

    return new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () =>
        socket.write(payload),
      )
      let response = ""

      socket.setEncoding("utf8")
      socket.on("data", (chunk) => (response += chunk))
      socket.on("error", reject)
      // Only resolves if the server closes the connection.
      socket.on("close", () => resolve(response))
    })
  }

  it("logs method, route pattern, status and duration of a request", async () => {
    const response = await fetch(`${base}/items/${MARKER}?q=${MARKER}`, {
      headers: { authorization: MARKER },
    })
    const lines = await linesUntil("request completed")

    expect(response.status).toBe(200)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual({
      level: 30,
      time: expect.any(Number),
      pid: expect.any(Number),
      hostname: expect.any(String),
      reqId: expect.any(String),
      method: "GET",
      route: "/items/:id",
      statusCode: 200,
      durationMs: expect.any(Number),
      msg: "request completed",
    })
    expectPrivate(lines)
  })

  it.each([
    ["malformed JSON", "application/json", `{"a": ${MARKER}`, 400],
    ["an unsupported media type", `text/${MARKER}`, MARKER, 415],
  ])("handles %s", async (_name, contentType, body, status) => {
    const response = await fetch(`${base}/body?q=${MARKER}`, {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    })
    const text = await response.text()
    const lines = await linesUntil("request completed")

    expect(response.status).toBe(status)
    expect(JSON.parse(text)).toEqual({
      error: response.statusText,
      statusCode: status,
    })
    expect(find(lines, "request failed")).toMatchObject({
      level: 30,
      err: { type: expect.any(String), statusCode: status },
      req: { method: "POST", route: "/body" },
    })
    expect(find(lines, "request failed")!.err).not.toHaveProperty("stack")
    expectPrivate(lines)
  })

  it("handles an unknown route", async () => {
    const response = await fetch(`${base}/${MARKER}?q=${MARKER}`)
    const text = await response.text()
    const lines = await linesUntil("request completed")

    expect(response.status).toBe(404)
    expect(JSON.parse(text)).toEqual({ error: "Not Found", statusCode: 404 })
    expect(find(lines, "route not found")).toMatchObject({ statusCode: 404 })
    expectPrivate(lines)
  })

  it.each([
    ["an undecodable path", `/items/%zz${MARKER}`, 400],
    ["an overlong parameter", `/items/${MARKER.repeat(20)}`, 414],
  ])("handles %s", async (_name, path, status) => {
    const response = await fetch(`${base}${path}`)
    const text = await response.text()
    const lines = await linesUntil("request failed")

    expect(response.status).toBe(status)
    expect(text).not.toContain(MARKER)
    expect(find(lines, "request failed")).toMatchObject({
      err: { statusCode: status },
    })
    expectPrivate(lines)
  })

  it("keeps only the stack frames of a server error", async () => {
    const response = await fetch(`${base}/throw?q=${MARKER}`)
    const text = await response.text()
    const lines = await linesUntil("request completed")
    const line = find(lines, "request failed")

    expect(response.status).toBe(500)
    expect(JSON.parse(text)).toEqual({
      error: "Internal Server Error",
      statusCode: 500,
    })
    expect(line).toMatchObject({
      level: 50,
      err: { type: "Error", statusCode: 500 },
    })
    expect((line!.err as { stack: string }).stack).toMatch(
      /^at .*app\.fixture\.ts/,
    )
    expectPrivate(lines)
  })

  it("handles a thrown value that is not an error", async () => {
    const response = await fetch(`${base}/throw-value?q=${MARKER}`)
    const lines = await linesUntil("request completed")

    expect(response.status).toBe(500)
    expect(find(lines, "request failed")).toMatchObject({
      err: { type: "string", statusCode: 500 },
    })
    expectPrivate(lines)
  })

  it.each([
    ["/raw-reply", "reply was already sent"],
    ["/double-reply", "error"],
    ["/log-error", "error"],
  ])("keeps the URL out of the warnings for %s", async (path, msg) => {
    await fetch(`${base}${path}?q=${MARKER}`)

    expectPrivate(await linesUntil(msg))
  })

  it.each([
    [
      "a malformed request",
      `GET / HTTP/1.1\r\nHost: a\r\nAuthorization: ${MARKER}\r\nbad header ${MARKER}\r\n\r\n`,
      400,
      "Bad Request",
    ],
    [
      "oversized headers",
      `GET / HTTP/1.1\r\nHost: a\r\nX-Big: ${MARKER.repeat(2000)}\r\n\r\n`,
      431,
      "Request Header Fields Too Large",
    ],
  ])("answers %s and closes", async (_name, payload, status, reason) => {
    const response = await sendRaw(payload)
    const lines = await linesUntil("client error")
    const [head, body] = response.split("\r\n\r\n")

    expect(head).toContain(`HTTP/1.1 ${status} ${reason}\r\n`)
    expect(JSON.parse(body!)).toEqual({ error: reason, statusCode: status })
    expect(find(lines, "client error")).toMatchObject({
      level: 30,
      type: "Error",
      code: expect.stringMatching(/^HPE_/),
      statusCode: status,
    })
    expectPrivate(lines)
  })

  it("leaves nothing private in any line after startup", async () => {
    await fetch(`${base}/health?q=${MARKER}`)
    await service.waitForLine((line) => line.route === "/health")

    expectPrivate(service.lines().slice(1))
  })
})
