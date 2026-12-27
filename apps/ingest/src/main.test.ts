import { spawnSync } from "node:child_process"
import { once } from "node:events"
import { connect } from "node:net"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { createApiKey } from "@baliset/db"
import { withTempDatabase } from "@baliset/db/testing"

import {
  freePort,
  startEntry,
  stubClickHouse,
  UNREACHABLE_STORES,
} from "./test-utils"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

describe("main", () => {
  it("exits non-zero on invalid config, naming the variable but not its value", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/main.ts"],
      {
        cwd: projectRoot,
        env: { ...process.env, ...UNREACHABLE_STORES, PORT: "secret-marker" },
        encoding: "utf8",
        timeout: 20_000,
      },
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("PORT")
    expect(result.stdout + result.stderr).not.toContain("secret-marker")
  }, 30_000)

  it("exits non-zero on ClickHouse options that the client refuses, without echoing them", async () => {
    const service = startEntry("src/main.ts", {
      env: { CLICKHOUSE_URL: "http://127.0.0.1:1?secret-marker=1" },
    })

    expect(await service.exited).toBe(1)
    expect(service.output()).toBe(
      "ingest: Invalid configuration: CLICKHOUSE_URL has options that the ClickHouse client refuses\n",
    )
  }, 30_000)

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

  it.each([
    ["uncaught exception", "throw new Error(marker)"],
    ["unhandled rejection", "Promise.reject(new Error(marker))"],
  ])(
    "names an %s on stderr when logging is silent",
    async (name, fail) => {
      const service = startEntry("src/main.ts", {
        env: {
          HOST: "127.0.0.1",
          LOG_LEVEL: "silent",
          PORT: await freePort(),
        },
        // Crashes once the service has started to listen.
        preload: `
          import { Server } from "node:net"
          const { listen } = Server.prototype
          Server.prototype.listen = function (...args) {
            setTimeout(() => {
              const marker = ["secret", "marker"].join("-")
              ${fail}
            }, 200)
            return listen.apply(this, args)
          }
        `,
      })

      expect(await service.exited).toBe(1)
      expect(service.output()).toBe(`ingest: ${name}\n`)
    },
    30_000,
  )

  it.skipIf(!process.env["DATABASE_URL"])(
    "answers a batch whose insert is under way, then exits 0",
    async () => {
      const postgres = await withTempDatabase()
      let inserts = 0
      let finishInsert = () => {}
      let inserting = () => {}
      const insertStarted = new Promise<void>(
        (resolve) => (inserting = resolve),
      )
      const clickhouse = await stubClickHouse((_request, response) => {
        // Discovery follows the event insert during shutdown.
        if (++inserts > 1) return response.end()
        finishInsert = () => response.end()
        inserting()
      })
      const port = await freePort()
      const service = startEntry("src/main.ts", {
        env: {
          CLICKHOUSE_URL: clickhouse.url,
          DATABASE_URL: postgres.url,
          HOST: "127.0.0.1",
          LOG_LEVEL: "trace",
          PORT: port,
        },
      })

      try {
        const { key } = await createApiKey(postgres.db, {
          project: "shop",
          environment: "production",
          name: "test",
        })

        await service.waitForLine(started)

        const answer = fetch(`http://127.0.0.1:${port}/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/vnd.baliset.v1+json",
          },
          body: JSON.stringify({
            events: [
              {
                event_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
                event_name: "checkout_started",
                timestamp: new Date().toISOString(),
                distinct_id: "user_1",
                properties: {},
                context: {
                  sdk: { name: "curl", version: "0" },
                  platform: "server",
                },
              },
            ],
          }),
        })

        await insertStarted
        service.child.kill("SIGTERM")
        // Long enough for the service to begin closing.
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(service.child.exitCode).toBeNull()
        finishInsert()

        const response = await answer
        expect(inserts).toBe(2)

        expect(await response.json()).toEqual({ accepted: 1, rejected: [] })
        expect(await service.exited).toBe(0)
        expect(service.output()).not.toContain("shutdown timed out")
      } finally {
        service.child.kill("SIGKILL")
        clickhouse.close()
        await postgres.dispose()
      }
    },
    30_000,
  )

  it("gives up on a request that keeps shutdown waiting", async () => {
    const port = await freePort()
    const service = startEntry("src/main.ts", {
      env: { HOST: "127.0.0.1", LOG_LEVEL: "trace", PORT: port },
    })

    await service.waitForLine(started)

    const socket = connect(Number(port), "127.0.0.1")

    socket.on("error", () => {})
    // The interim response shows that the service is waiting for the body.
    socket.write(
      "POST /x HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n",
    )
    await once(socket, "data")

    const timer = setTimeout(() => service.child.kill("SIGKILL"), 15_000)

    service.child.kill("SIGTERM")

    expect(await service.exited).toBe(1)
    expect(service.output()).toContain("ingest: shutdown timed out\n")

    clearTimeout(timer)
    socket.destroy()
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
