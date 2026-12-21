import Fastify from "fastify"

import type { Config } from "./config"

export function buildApp(config: Config) {
  const app = Fastify({ logger: { level: config.logLevel } })

  app.get("/health", async () => ({ status: "ok" }))

  return app
}
