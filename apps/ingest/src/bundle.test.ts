import { once } from "node:events"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { withTempDatabase } from "@baliset/clickhouse/testing"
import { createApiKey } from "@baliset/db"
import { withTempDatabase as withTempPostgres } from "@baliset/db/testing"
import { MAX_EVENT_BYTES } from "@baliset/schema"

import type { LogLine } from "./test-utils"

import { bundle } from "../build"
import { freePort, startNode } from "./test-utils"

const MARKER = "secret-marker"

describe("the production bundle", () => {
  // Outside the repository, so that no node_modules can be found from it.
  let root: string
  const running: ReturnType<typeof startNode>[] = []

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "baliset-ingest-"))
    await Promise.all([
      bundle({ outdir: join(root, "main") }),
      bundle({
        entry: "src/app.fixture.ts",
        outdir: join(root, "app-fixture"),
      }),
      bundle({
        entry: "src/main.fixture.ts",
        outdir: join(root, "main-fixture"),
      }),
      bundle({
        entry: "src/clickhouse.fixture.ts",
        outdir: join(root, "clickhouse-fixture"),
      }),
    ])
  }, 60_000)

  afterEach(async () => {
    for (const { child, exited } of running.splice(0)) {
      child.kill("SIGKILL")
      await exited
    }
  })

  afterAll(() => rm(root, { force: true, recursive: true }))

  function run(name: string, env: Record<string, string>) {
    const service = startNode(["--enable-source-maps", "main.mjs"], {
      cwd: join(root, name),
      // pnpm sets NODE_PATH, which would hide a dependency left unbundled.
      env: { HOST: "127.0.0.1", NODE_OPTIONS: "", NODE_PATH: "", ...env },
    })

    running.push(service)

    return service
  }

  const started = ({ msg }: LogLine) => msg === "ingest started"

  async function start(name = "main", env: Record<string, string> = {}) {
    const port = await freePort()
    const service = run(name, { LOG_LEVEL: "trace", PORT: port, ...env })
    const line = await service.waitForLine(started)

    return { base: `http://127.0.0.1:${port}`, line, service }
  }

  it("is one .mjs file with its source map and the notices", async () => {
    expect((await readdir(join(root, "main"))).sort()).toEqual([
      "THIRD_PARTY_NOTICES.txt",
      "main.mjs",
      "main.mjs.map",
    ])
  })

  it("logs maxEventBytes at startup and answers GET /health", async () => {
    const { base, line } = await start()
    const response = await fetch(`${base}/health`)

    expect(line.maxEventBytes).toBe(MAX_EVENT_BYTES)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: "ok" })
  }, 30_000)

  it("keeps the path and query of an unknown route out of the logs", async () => {
    const { base, service } = await start()
    const response = await fetch(`${base}/${MARKER}?q=${MARKER}`)

    await service.waitForLine(({ msg }) => msg === "request completed")

    expect(response.status).toBe(404)
    expect(service.lines().map(({ msg }) => msg)).toContain("route not found")
    expect(service.output()).not.toContain(MARKER)
  }, 30_000)

  it.each(["SIGTERM", "SIGINT"] as const)(
    "exits 0 on %s",
    async (signal) => {
      const { service } = await start()

      service.child.kill(signal)

      expect(await service.exited).toBe(0)
    },
    30_000,
  )

  it("exits 1 with a fixed message when the port is in use", async () => {
    const blocker = createServer().listen(0, "127.0.0.1")

    await once(blocker, "listening")

    const { port } = blocker.address() as AddressInfo
    const service = run("main", { LOG_LEVEL: "silent", PORT: String(port) })

    expect(await service.exited).toBe(1)
    expect(service.output()).toBe("ingest: failed to listen (EADDRINUSE)\n")

    blocker.close()
  }, 30_000)

  it("exits 1 on invalid config, naming the variable but not its value", async () => {
    const service = run("main", { PORT: MARKER })

    expect(await service.exited).toBe(1)
    expect(service.output()).toBe(
      "ingest: Invalid configuration: PORT must be an integer from 1 to 65535\n",
    )
  }, 30_000)

  it("names the TypeScript source in the frames of a server error", async () => {
    const service = run("app-fixture", {})
    const { msg } = await service.waitForLine((line) =>
      Boolean(line.msg?.startsWith("Server listening at ")),
    )
    const base = msg!.replace("Server listening at ", "")
    const response = await fetch(`${base}/throw?q=${MARKER}`)
    const line = await service.waitForLine(
      (entry) => entry.msg === "request failed",
    )

    expect(response.status).toBe(500)
    expect((line.err as { stack: string }).stack).toMatch(
      /^at .*\/src\/app\.fixture\.ts:\d+:\d+/,
    )
    expect(service.output()).not.toContain(MARKER)
  }, 30_000)

  it.each([
    ["uncaught exception", "SIGUSR2", "throwError"],
    ["unhandled rejection", "SIGHUP", "rejectPromise"],
  ] as const)(
    "logs an %s without its message and exits 1",
    async (msg, signal, frame) => {
      const { service } = await start("main-fixture")

      service.child.kill(signal)

      expect(await service.exited).toBe(1)

      const line = service.lines().find((entry) => entry.msg === msg)

      expect(line).toMatchObject({ level: 60, err: { type: "Error" } })
      expect((line!.err as { stack: string }).stack).toMatch(
        new RegExp(`^at .*${frame} .*/src/main\\.fixture\\.ts:\\d+:\\d+`),
      )
      expect(service.output()).not.toContain(MARKER)
    },
    30_000,
  )

  it.skipIf(!process.env["CLICKHOUSE_URL"]).each([false, true])(
    "knows the ClickHouse migrations without their files (migrated: %s)",
    async (migrated) => {
      const temp = await withTempDatabase({ migrate: migrated })

      try {
        const service = run("clickhouse-fixture", { CLICKHOUSE_URL: temp.url })

        expect(await service.exited).toBe(0)
        expect(service.lines()).toEqual([{ migrated }])
      } finally {
        await temp.dispose()
      }
    },
    30_000,
  )

  it.skipIf(!process.env["CLICKHOUSE_URL"] || !process.env["DATABASE_URL"])(
    "stores a batch through the bundled Postgres and ClickHouse clients",
    async () => {
      const postgres = await withTempPostgres()
      const clickhouse = await withTempDatabase()

      try {
        const { key } = await createApiKey(postgres.db, {
          project: "shop",
          environment: "production",
          name: "test",
        })
        const { base, service } = await start("main", {
          CLICKHOUSE_URL: clickhouse.url,
          DATABASE_URL: postgres.url,
        })
        expect((await fetch(`${base}/ready`)).status).toBe(200)

        const response = await fetch(`${base}/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/vnd.baliset.v1+json",
          },
          body: JSON.stringify({
            events: [
              {
                event_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
                event_name: MARKER,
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

        expect(await response.json()).toEqual({ accepted: 1, rejected: [] })

        const rows = await clickhouse.client.query({
          query: "SELECT event_name FROM events",
          format: "JSONEachRow",
        })

        expect(await rows.json()).toEqual([{ event_name: MARKER }])

        // The open connections do not keep it from stopping.
        service.child.kill("SIGTERM")
        expect(await service.exited).toBe(0)
        expect(service.output()).not.toContain(MARKER)
        expect(service.output()).not.toContain(key)
      } finally {
        await postgres.dispose()
        await clickhouse.dispose()
      }
    },
    60_000,
  )

  it("ships the licenses of the bundled packages, not of our own", async () => {
    const notices = await readFile(
      join(root, "main", "THIRD_PARTY_NOTICES.txt"),
      "utf8",
    )

    expect(notices).toMatch(/^fastify@\d+\.\d+\.\d+ \(MIT\)$/m)
    expect(notices).toMatch(/^pg@\d+\.\d+\.\d+ \(MIT\)$/m)
    expect(notices).toMatch(/^@clickhouse\/client@.* \(Apache-2\.0\)$/m)
    expect(notices).toMatch(/^@fastify\/cors@.* \(MIT\)$/m)
    expect(notices).toMatch(/^zod@\d+\.\d+\.\d+ \(MIT\)$/m)
    expect(notices).toContain("Copyright (c) 2016-present The Fastify team")
    // Ships no license file, so its declared license and author are listed.
    expect(notices).toMatch(/^abstract-logging@.* \(MIT\)$/m)
    expect(notices).toContain("James Sumners")
    expect(notices).not.toContain("@baliset/")
    expect(notices).not.toContain("esbuild@")
  })

  it("leaves the TypeScript source out of the source map", async () => {
    const map = JSON.parse(
      await readFile(join(root, "main", "main.mjs.map"), "utf8"),
    ) as { sourcesContent?: unknown }

    expect(map.sourcesContent).toBeUndefined()
  })

  it("fails on a bundled package that states no license", async () => {
    const stub = join(root, "unlicensed", "node_modules", "stub")
    const entry = join(root, "unlicensed", "entry.js")

    await mkdir(stub, { recursive: true })
    await writeFile(
      join(stub, "package.json"),
      JSON.stringify({ name: "stub", version: "1.0.0", main: "index.js" }),
    )
    await writeFile(join(stub, "index.js"), "export default 1\n")
    await writeFile(entry, 'import stub from "stub"\nconsole.log(stub)\n')

    await expect(
      bundle({ entry, outdir: join(root, "unlicensed", "out") }),
    ).rejects.toThrow("stub@1.0.0 states no license")
  })

  it("has a notice for every package in the source map", async () => {
    const outdir = join(root, "main")
    const { sources } = JSON.parse(
      await readFile(join(outdir, "main.mjs.map"), "utf8"),
    ) as { sources: string[] }
    const directories = new Set(
      sources.flatMap(
        (path) => /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path) ?? [],
      ),
    )
    const bundled = await Promise.all(
      [...directories].map(async (directory) => {
        const { name, version } = JSON.parse(
          await readFile(resolve(outdir, directory, "package.json"), "utf8"),
        ) as { name: string; version: string }

        return `${name}@${version}`
      }),
    )
    const notices = await readFile(
      join(outdir, "THIRD_PARTY_NOTICES.txt"),
      "utf8",
    )
    const headings = notices
      .split(`\n${"-".repeat(80)}\n\n`)
      .slice(1)
      .map((notice) => notice.slice(0, notice.indexOf(" (")))

    expect(bundled).toContainEqual(expect.stringMatching(/^fastify@/))
    expect(headings).toEqual(expect.arrayContaining(bundled))
  })
})
