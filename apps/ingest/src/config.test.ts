import { describe, expect, it } from "vitest"

import { loadConfig } from "./config"

const stores = {
  CLICKHOUSE_URL: "http://user:password@clickhouse:8123/events",
  DATABASE_URL: "postgres://user:password@postgres:5432/system",
}

describe("loadConfig", () => {
  it("applies the defaults when only the stores are set", () => {
    expect(loadConfig(stores)).toEqual({
      clickhouseUrl: stores.CLICKHOUSE_URL,
      databaseUrl: stores.DATABASE_URL,
      host: "127.0.0.1",
      port: 3001,
      logLevel: "info",
    })
  })

  it("reads HOST, PORT and LOG_LEVEL", () => {
    const env = { HOST: "0.0.0.0", PORT: "8080", LOG_LEVEL: "silent" }

    expect(loadConfig({ ...stores, ...env })).toMatchObject({
      host: "0.0.0.0",
      port: 8080,
      logLevel: "silent",
    })
  })

  it("requires both stores", () => {
    expect(() => loadConfig({})).toThrow(
      /^Invalid configuration: (?=.*CLICKHOUSE_URL)(?=.*DATABASE_URL)/,
    )
  })

  it("accepts a postgresql URL and an https URL", () => {
    const env = {
      CLICKHOUSE_URL: "https://clickhouse:8443",
      DATABASE_URL: "postgresql://postgres/system",
    }

    expect(loadConfig(env)).toMatchObject({
      clickhouseUrl: env.CLICKHOUSE_URL,
      databaseUrl: env.DATABASE_URL,
    })
  })

  it.each(["1", "65535"])("accepts PORT %s", (port) => {
    expect(loadConfig({ ...stores, PORT: port }).port).toBe(Number(port))
  })

  it.each(["fatal", "error", "warn", "info", "debug", "trace", "silent"])(
    "accepts LOG_LEVEL %s",
    (level) => {
      expect(loadConfig({ ...stores, LOG_LEVEL: level }).logLevel).toBe(level)
    },
  )

  it.each([
    ["HOST", ""],
    ["PORT", ""],
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "80.5"],
    ["PORT", "-1"],
    ["PORT", "0x50"],
    ["PORT", "1e3"],
    ["PORT", "secret-marker"],
    ["LOG_LEVEL", "secret-marker"],
    ["LOG_LEVEL", "INFO"],
    ["DATABASE_URL", ""],
    ["DATABASE_URL", "secret-marker"],
    ["DATABASE_URL", "http://postgres"],
    ["CLICKHOUSE_URL", ""],
    ["CLICKHOUSE_URL", "secret-marker"],
    ["CLICKHOUSE_URL", "clickhouse://clickhouse"],
  ])("rejects %s=%j, naming the variable only", (name, value) => {
    expect(() => loadConfig({ ...stores, [name]: value })).toThrow(name)

    if (value === "secret-marker") {
      expect(() => loadConfig({ ...stores, [name]: value })).not.toThrow(value)
    }
  })
})
