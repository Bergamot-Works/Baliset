import type { FastifyInstance } from "fastify"
import Fastify from "fastify"

import { createClickHouse, createEventWriter } from "@baliset/clickhouse"
import { createDb, findApiKey } from "@baliset/db"

import type { Config } from "./config"

import { batchRoute } from "./batch-route"
import {
  handleClientError,
  handleError,
  handleNotFound,
} from "./error-handlers"
import { createKeyStore } from "./keys"
import { loggingOptions } from "./logging"

// How long a client has to send a whole request. Fastify's default is no limit.
const REQUEST_TIMEOUT_MS = 30_000

// For a connection and for a query each. A key lookup needs both.
const POSTGRES_TIMEOUT_MS = 2_000

// An insert holds its connection until ClickHouse has written the rows, so this
// limits the batches stored at once. Others wait, within the insert's deadline.
const CLICKHOUSE_CONNECTIONS = 100

// The client's own message can quote the URL.
function connectClickHouse(url: string) {
  try {
    return createClickHouse(url, {
      // Its log lines would quote event data.
      logging: false,
      maxOpenConnections: CLICKHOUSE_CONNECTIONS,
    })
  } catch {
    throw new Error(
      "Invalid configuration: CLICKHOUSE_URL has options that the ClickHouse client refuses",
    )
  }
}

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

  // Neither connects before the first batch.
  const clickhouse = connectClickHouse(config.clickhouseUrl)
  const db = createDb(config.databaseUrl, {
    connectTimeoutMs: POSTGRES_TIMEOUT_MS,
    onIdleError: (error) =>
      app.log.warn({ err: error }, "idle Postgres connection failed"),
    queryTimeoutMs: POSTGRES_TIMEOUT_MS,
  })

  // Runs once the server has answered its last request.
  app.addHook("onClose", async () => {
    await Promise.all([clickhouse.close(), db.destroy()])
  })

  void app.register(batchRoute, {
    keys: createKeyStore((key) => findApiKey(db, key)),
    prefix: "/v1",
    writer: createEventWriter(clickhouse),
  })

  return app
}
