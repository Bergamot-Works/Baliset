import { MAX_EVENT_BYTES } from "@baliset/schema"

import type { Config } from "./config"

import { buildApp } from "./app"
import { loadConfig } from "./config"

async function main() {
  let config: Config

  try {
    config = loadConfig(process.env)
  } catch (error) {
    process.stderr.write(`ingest: ${(error as Error).message}\n`)
    process.exitCode = 1
    return
  }

  const app = buildApp(config)

  try {
    await app.listen({ host: config.host, port: config.port })
  } catch {
    // Written directly so that no LOG_LEVEL can hide it.
    process.stderr.write("ingest: failed to listen\n")
    process.exitCode = 1
    await app.close()
    return
  }

  // Once: a second signal falls through to the default and kills the process.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      app.close().catch(() => {
        process.stderr.write("ingest: failed to shut down cleanly\n")
        process.exitCode = 1
      })
    })
  }

  app.log.info({ maxEventBytes: MAX_EVENT_BYTES }, "ingest started")
}

void main()
