import { describe, expect, it } from "vitest"

import { loadConfig } from "./config"

describe("loadConfig", () => {
  it("applies the defaults when nothing is set", () => {
    expect(loadConfig({})).toEqual({
      host: "127.0.0.1",
      port: 3001,
      logLevel: "info",
    })
  })

  it("reads HOST, PORT and LOG_LEVEL", () => {
    const env = { HOST: "0.0.0.0", PORT: "8080", LOG_LEVEL: "silent" }

    expect(loadConfig(env)).toEqual({
      host: "0.0.0.0",
      port: 8080,
      logLevel: "silent",
    })
  })

  it.each(["1", "65535"])("accepts PORT %s", (port) => {
    expect(loadConfig({ PORT: port }).port).toBe(Number(port))
  })

  it.each(["fatal", "error", "warn", "info", "debug", "trace", "silent"])(
    "accepts LOG_LEVEL %s",
    (level) => {
      expect(loadConfig({ LOG_LEVEL: level }).logLevel).toBe(level)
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
  ])("rejects %s=%j, naming the variable only", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name)

    if (value === "secret-marker") {
      expect(() => loadConfig({ [name]: value })).not.toThrow(value)
    }
  })
})
