import type { FastifyInstance } from "fastify"
import Fastify from "fastify"

import type { Config } from "./config"

import {
  handleClientError,
  handleError,
  handleNotFound,
} from "./error-handlers"
import { loggingOptions } from "./logging"

// How long a client has to send a whole request. Fastify's default is no limit.
const REQUEST_TIMEOUT_MS = 30_000

export function buildApp(
  config: Config,
  { requestTimeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
  const app = Fastify({
    ...loggingOptions(config.logLevel),
    clientErrorHandler(this: FastifyInstance, error, socket) {
      handleClientError(this.log, error, socket)
    },
    // Errors raised by the router, before a route and its error handler apply.
    frameworkErrors: handleError,
    // Node swaps the two limits if the one for headers is the larger.
    http: {
      connectionsCheckingInterval: Math.min(requestTimeoutMs, 5_000),
      headersTimeout: requestTimeoutMs,
    },
    requestTimeout: requestTimeoutMs,
  })

  app.setErrorHandler(handleError)
  app.setNotFoundHandler(handleNotFound)

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url,
        statusCode: reply.statusCode,
        durationMs: reply.elapsedTime,
      },
      "request completed",
    )
  })

  app.get("/health", async () => ({ status: "ok" }))

  return app
}
