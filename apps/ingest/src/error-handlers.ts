import { STATUS_CODES } from "node:http"
import type { Socket } from "node:net"

import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify"

import { AnsweredError, describeError, errorStatus } from "./logging"

// Fixed messages and bodies only: nothing from the request is logged or echoed.

// Connections whose failure handleClientError has already logged.
const rejected = new WeakSet<Socket>()

function errorBody(statusCode: number) {
  return { error: STATUS_CODES[statusCode], statusCode }
}

export function handleError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const statusCode = errorStatus(error, reply.statusCode)
  // A broken or aborted body reaches both handlers. Log it once: the status
  // here was never sent.
  if (statusCode < 500 && rejected.has(request.raw.socket)) return

  const level = statusCode >= 500 ? "error" : "info"

  const err = new AnsweredError(error, statusCode)

  request.log[level]({ err, req: request }, "request failed")
  void reply.code(statusCode).send(errorBody(statusCode))
}

export function handleNotFound(request: FastifyRequest, reply: FastifyReply) {
  request.log.info({ req: request, statusCode: 404 }, "route not found")
  void reply.code(404).send(errorBody(404))
}

const clientErrorStatus: Record<string, number> = {
  ERR_HTTP_REQUEST_TIMEOUT: 408,
  HPE_HEADER_OVERFLOW: 431,
}

/** Answers a request that the HTTP parser rejected, and closes the connection. */
export function handleClientError(
  log: FastifyBaseLogger,
  error: NodeJS.ErrnoException,
  socket: Socket,
) {
  // The client is gone, so there is nobody to answer.
  if (error.code === "ECONNRESET" || socket.destroyed) return

  const statusCode = clientErrorStatus[error.code ?? ""] ?? 400

  rejected.add(socket)
  log.info(describeError(error, statusCode), "client error")

  if (socket.writable) {
    const body = JSON.stringify(errorBody(statusCode))

    socket.write(
      [
        `HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode]}`,
        "Connection: close",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n"),
    )
  }

  socket.destroy()
}
