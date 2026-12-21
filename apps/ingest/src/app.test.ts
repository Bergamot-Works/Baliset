import { afterEach, describe, expect, it } from "vitest"

import { buildApp } from "./app"
import { loadConfig } from "./config"

describe("buildApp", () => {
  const app = buildApp(loadConfig({ LOG_LEVEL: "silent" }))

  afterEach(() => app.close())

  it("answers GET /health without listening", async () => {
    const response = await app.inject({ method: "GET", url: "/health" })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: "ok" })
    expect(app.server.listening).toBe(false)
  })
})
