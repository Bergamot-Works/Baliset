import { STATUS_CODES } from "node:http"
import type { Socket } from "node:net"

import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify"

import { AnsweredError, describeError, errorStatus } from "./logging"

// Fixed messages and bodies only: nothing from the request is logged or echoed.

// Connections whose failure handleClientError has already logged.
const rejected = new WeakSet<Socket>()

// Errors are problem details (RFC 9457). There is no `type`, which makes it
// "about:blank": the title is that of the status, and `code` says more.
const PROBLEM_TYPE = "application/problem+json"

function problem(status: number, code?: string) {
  return { title: STATUS_CODES[status], status, ...(code && { code }) }
}

export function handleError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  answerError(error, errorStatus(error, reply.statusCode), request, reply)
}

/** Logs an error and answers it. `code` is a fixed name that clients rely on. */
export function answerError(
  error: unknown,
  statusCode: number,
  request: FastifyRequest,
  reply: FastifyReply,
  code?: string,
) {
  // A broken or aborted body reaches both handlers. Log it once: the status
  // here was never sent.
  if (statusCode < 500 && rejected.has(request.raw.socket)) return

  const level = statusCode >= 500 ? "error" : "info"

  const err = new AnsweredError(error, statusCode)

  request.log[level]({ err, req: request }, "request failed")
  void reply.code(statusCode).type(PROBLEM_TYPE).send(problem(statusCode, code))
}

export function handleNotFound(request: FastifyRequest, reply: FastifyReply) {
  request.log.info({ req: request, statusCode: 404 }, "route not found")
  void reply.code(404).type(PROBLEM_TYPE).send(problem(404))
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
    const body = JSON.stringify(problem(statusCode))

    socket.write(
      [
        `HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode]}`,
        "Connection: close",
        `Content-Type: ${PROBLEM_TYPE}`,
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n"),
    )
  }

  socket.destroy()
}
