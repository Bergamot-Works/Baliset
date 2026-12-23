import type { Socket } from "node:net"

import type { FastifyBaseLogger } from "fastify"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { buildApp } from "./app"
import { loadConfig } from "./config"
import { handleClientError, handleError } from "./error-handlers"
import { loggingOptions } from "./logging"
import { UNREACHABLE_STORES } from "./test-utils"

const MARKER = "secret-marker"

describe("the status of a failed request", () => {
  const app = buildApp(
    loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" }),
  )
  const cases = [
    ["error.statusCode", { statusCode: 409, status: 410 }, 418, 409],
    ["error.status", { status: 410 }, 418, 410],
    ["the reply", {}, 418, 418],
    ["neither, for a reply status below 400", {}, 201, 500],
    ["neither, for an error status below 400", { status: 302 }, 200, 500],
  ] as const

  beforeAll(async () => {
    for (const [index, [, properties, replyStatus]] of cases.entries()) {
      app.get(`/${index}`, async (_request, reply) => {
        reply.code(replyStatus)

        throw Object.assign(new Error(MARKER), properties)
      })
    }

    await app.ready()
  })

  afterAll(() => app.close())

  it.each(cases.map(([name, , , expected], index) => [name, index, expected]))(
    "comes from %s",
    async (_name, index, expected) => {
      const response = await app.inject({ method: "GET", url: `/${index}` })

      expect(response.statusCode).toBe(expected)
      expect(response.json()).toMatchObject({ status: expected })
      expect(response.headers["content-type"]).toMatch(
        /^application\/problem\+json/,
      )
      expect(response.body).not.toContain(MARKER)
    },
  )

  it("is also the status that is logged", () => {
    const info = vi.fn()
    const reply = {
      statusCode: 418,
      code: vi.fn(),
      send: vi.fn(),
      type: vi.fn(),
    }

    reply.code.mockReturnValue(reply)
    reply.type.mockReturnValue(reply)
    const request = { log: { info }, raw: { socket: { destroyed: false } } }

    handleError(new Error(MARKER), request as never, reply as never)

    const { err } = info.mock.calls[0]![0] as { err: unknown }
    const { serializers } = loggingOptions("info").logger

    expect(serializers.err(err)).toEqual({ type: "Error", statusCode: 418 })
  })
})

describe("an error on a request the HTTP parser rejected", () => {
  function fail(statusCode: number, { rejected = true } = {}) {
    const log = { error: vi.fn(), info: vi.fn() }
    const reply = {
      statusCode: 200,
      code: vi.fn(),
      send: vi.fn(),
      type: vi.fn(),
    }
    const socket = { destroyed: false, writable: false, destroy: vi.fn() }

    reply.code.mockReturnValue(reply)
    reply.type.mockReturnValue(reply)

    if (rejected) {
      handleClientError(
        { info: vi.fn() } as unknown as FastifyBaseLogger,
        Object.assign(new Error(MARKER), { code: "HPE_INVALID_EOF_STATE" }),
        socket as unknown as Socket,
      )
    }

    socket.destroyed = true
    handleError(
      Object.assign(new Error(MARKER), { statusCode }),
      { log, raw: { socket } } as never,
      reply as never,
    )

    return log
  }

  it("is not logged a second time", () => {
    expect(fail(400).info).not.toHaveBeenCalled()
  })

  it("is still logged when the server caused it", () => {
    expect(fail(500).error).toHaveBeenCalled()
  })

  it("is logged when the client left without a parser error", () => {
    expect(fail(400, { rejected: false }).info).toHaveBeenCalled()
  })
})

describe("handleClientError", () => {
  function handle(
    code: string,
    state: { destroyed?: boolean; writable?: boolean } = {},
  ) {
    const log = { info: vi.fn() }
    const socket = {
      destroyed: false,
      writable: true,
      write: vi.fn(),
      destroy: vi.fn(),
      ...state,
    }

    handleClientError(
      log as unknown as FastifyBaseLogger,
      Object.assign(new Error(MARKER), { code }),
      socket as unknown as Socket,
    )

    return { log, socket }
  }

  it("answers a request timeout with 408 and closes", () => {
    const { log, socket } = handle("ERR_HTTP_REQUEST_TIMEOUT")

    expect(socket.write).toHaveBeenCalledWith(
      expect.stringMatching(/^HTTP\/1\.1 408 Request Timeout\r\n/),
    )
    expect(socket.write.mock.calls[0]![0]).not.toContain(MARKER)
    expect(socket.write.mock.calls[0]![0]).toContain(
      "Content-Type: application/problem+json\r\n",
    )
    expect(socket.destroy).toHaveBeenCalled()
    expect(log.info).toHaveBeenCalledWith(
      { type: "Error", code: "ERR_HTTP_REQUEST_TIMEOUT", statusCode: 408 },
      "client error",
    )
  })

  it("closes a socket that cannot be written to", () => {
    const { log, socket } = handle("HPE_INVALID_METHOD", { writable: false })

    expect(log.info).toHaveBeenCalled()
    expect(socket.write).not.toHaveBeenCalled()
    expect(socket.destroy).toHaveBeenCalled()
  })

  it.each([
    ["the connection was reset", "ECONNRESET", {}],
    ["the socket is destroyed", "HPE_INVALID_METHOD", { destroyed: true }],
  ])("does nothing when %s", (_name, code, state) => {
    const { log, socket } = handle(code, state)

    expect(log.info).not.toHaveBeenCalled()
    expect(socket.write).not.toHaveBeenCalled()
    expect(socket.destroy).not.toHaveBeenCalled()
  })
})
