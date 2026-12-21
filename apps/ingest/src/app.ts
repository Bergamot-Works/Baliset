import type { FastifyInstance } from "fastify"
import Fastify from "fastify"

import type { Config } from "./config"

import {
  handleClientError,
  handleError,
  handleNotFound,
} from "./error-handlers"
import { loggingOptions } from "./logging"

export function buildApp(config: Config) {
  const app = Fastify({
    ...loggingOptions(config.logLevel),
    clientErrorHandler(this: FastifyInstance, error, socket) {
      handleClientError(this.log, error, socket)
    },
    // Errors raised by the router, before a route and its error handler apply.
    frameworkErrors: handleError,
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
