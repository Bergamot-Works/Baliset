import { spawnSync } from "node:child_process"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { startEntry } from "./test-utils"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

describe("main", () => {
  it("exits non-zero on invalid config, naming the variable but not its value", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/main.ts"],
      {
        cwd: projectRoot,
        env: { ...process.env, PORT: "secret-marker" },
        encoding: "utf8",
        timeout: 20_000,
      },
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("PORT")
    expect(result.stdout + result.stderr).not.toContain("secret-marker")
  }, 30_000)

  // The port is not under test here, but it has to be free.
  async function freePort() {
    const server = createServer().listen(0, "127.0.0.1")

    await once(server, "listening")

    const { port } = server.address() as AddressInfo

    server.close()
    await once(server, "close")

    return String(port)
  }

  async function start(preload?: string) {
    return startEntry("src/main.ts", {
      env: { HOST: "127.0.0.1", LOG_LEVEL: "trace", PORT: await freePort() },
      preload,
    })
  }

  const started = ({ msg }: { msg?: string }) => msg === "ingest started"

  it.each(["SIGTERM", "SIGINT"] as const)(
    "exits 0 on %s",
    async (signal) => {
      const service = await start()

      await service.waitForLine(started)
      service.child.kill(signal)

      expect(await service.exited).toBe(0)
    },
    30_000,
  )

  it("exits 0 on a signal that arrives while it starts to listen", async () => {
    const service = await start(`
      import { Server } from "node:net"
      const { listen } = Server.prototype
      Server.prototype.listen = function (...args) {
        process.emit("SIGTERM")
        return listen.apply(this, args)
      }
    `)
    const timer = setTimeout(() => service.child.kill("SIGKILL"), 10_000)

    expect(await service.exited).toBe(0)
    clearTimeout(timer)
  }, 30_000)

  it("exits at once on a second signal of the other kind", async () => {
    const service = await start(`
      process.on("SIGUSR2", () => {
        process.emit("SIGTERM")
        process.emit("SIGINT")
      })
    `)

    await service.waitForLine(started)
    service.child.kill("SIGUSR2")

    expect(await service.exited).toBe(1)
  }, 30_000)

  it.each([
    ["uncaught exception", "throw error"],
    ["unhandled rejection", "Promise.reject(error)"],
  ])(
    "logs an %s without its message and exits 1",
    async (msg, fail) => {
      // The marker is joined at run time because frames quote the preload's URL.
      const service = await start(`
      process.on("SIGUSR2", function crash() {
        const marker = ["secret", "marker"].join("-")
        const error = new Error(marker + "\\n    at " + marker + " (a.ts:1:1)")
        ${fail}
      })
    `)

      await service.waitForLine(started)
      service.child.kill("SIGUSR2")

      expect(await service.exited).toBe(1)

      const line = service.lines().find((entry) => entry.msg === msg)

      expect(line).toMatchObject({
        level: 60,
        err: { type: "Error", statusCode: 500 },
      })
      expect((line!.err as { stack: string }).stack).toMatch(/^at .*crash/)
      expect(service.output()).not.toContain("secret-marker")
    },
    30_000,
  )
})
