import type { FastifyInstance } from "fastify"

import { MAX_EVENT_BYTES } from "@baliset/schema"

import type { Config } from "./config"

import { buildApp } from "./app"
import { loadConfig } from "./config"

// Below the 10 seconds Docker waits before it kills the container.
const SHUTDOWN_TIMEOUT_MS = 8_000

async function main() {
  let app: FastifyInstance
  let config: Config

  try {
    config = loadConfig(process.env)
    app = buildApp(config)
  } catch (error) {
    process.stderr.write(`ingest: ${(error as Error).message}\n`)
    process.exitCode = 1
    return
  }

  // By default Node prints the error with its message, which can quote a request.
  for (const [event, message] of [
    ["uncaughtException", "uncaught exception"],
    ["unhandledRejection", "unhandled rejection"],
  ] as const) {
    process.on(event, (error: unknown) => {
      app.log.fatal({ err: error }, message)

      if (config.logLevel === "silent") {
        process.stderr.write(`ingest: ${message}\n`)
      }

      process.exit(1)
    })
  }

  let listening = false
  let stopping = false

  function close() {
    // Node stops enforcing the request timeout once the server is closing.
    setTimeout(() => {
      process.stderr.write("ingest: shutdown timed out\n")
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS).unref()

    app.close().catch(() => {
      process.stderr.write("ingest: failed to shut down cleanly\n")
      process.exitCode = 1
    })
  }

  // The first signal closes the app, once it is listening. A second one of
  // either kind exits explicitly: as PID 1 in a container, Node gets no default
  // signal action to fall back on.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (stopping) process.exit(1)

      stopping = true

      if (listening) close()
    })
  }

  try {
    await app.listen({ host: config.host, port: config.port })
  } catch (error) {
    // Written directly so that no LOG_LEVEL can hide it. The code, such as
    // EADDRINUSE, says why without quoting anything.
    const { code } = error as NodeJS.ErrnoException

    process.stderr.write(
      `ingest: failed to listen${code ? ` (${code})` : ""}\n`,
    )
    process.exitCode = 1
    await app.close()
    return
  }

  listening = true

  if (stopping) {
    close()
    return
  }

  app.log.info({ maxEventBytes: MAX_EVENT_BYTES }, "ingest started")
}

void main()
