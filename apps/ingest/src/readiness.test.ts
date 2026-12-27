import { once } from "node:events"
import type { ServerResponse } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { createServer } from "node:net"

import type { FastifyInstance } from "fastify"
import { sql } from "kysely"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { migrationNames } from "@baliset/clickhouse"
import {
  type TempDatabase as TempClickHouse,
  withTempDatabase as withTempClickHouse,
} from "@baliset/clickhouse/testing"
import { createApiKey, generateApiKey, migrateToLatest } from "@baliset/db"
import {
  type TempDatabase as TempPostgres,
  withTempDatabase as withTempPostgres,
} from "@baliset/db/testing"

import { buildApp } from "./app"
import { loadConfig } from "./config"
import { createReadiness, type StoreCheck } from "./readiness"
import { stubClickHouse, UNREACHABLE_STORES } from "./test-utils"

const notReady = { status: "unavailable" }

const ready = (app: FastifyInstance) =>
  app.inject({ method: "GET", url: "/ready" })

const batch = (app: FastifyInstance, key: string) =>
  app.inject({
    method: "POST",
    url: "/events",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/vnd.baliset.v1+json",
    },
    payload: {
      events: [
        {
          event_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
          event_name: "checkout_started",
          timestamp: new Date().toISOString(),
          distinct_id: "user_1",
          properties: {},
          context: { sdk: { name: "curl", version: "0" }, platform: "server" },
        },
      ],
    },
  })

describe("createReadiness", () => {
  const warn = vi.fn()
  const yes: StoreCheck = async () => true
  const create = (postgres: StoreCheck, clickhouse: StoreCheck = yes) =>
    createReadiness({ clickhouse, postgres }, { warn })

  beforeEach(() => {
    warn.mockReset()
    vi.useRealTimers()
  })

  it("passes when every store is migrated", async () => {
    expect(await create(yes).check()).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it("fails and names the store that is not migrated", async () => {
    expect(await create(async () => false).check()).toBe(false)
    expect(warn.mock.calls).toEqual([
      [{ store: "postgres" }, "store migrations not applied"],
    ])
  })

  it("logs the code of a failure, never its message", async () => {
    const readiness = create(async () => {
      throw Object.assign(new Error("secret-marker"), { code: "ECONNREFUSED" })
    })

    expect(await readiness.check()).toBe(false)
    expect(warn.mock.calls).toEqual([
      [{ store: "postgres", code: "ECONNREFUSED" }, "store not ready"],
    ])
  })

  it("gives each store 2 seconds in total", async () => {
    let signal: AbortSignal | undefined
    const start = performance.now()
    const readiness = create(
      () => new Promise(() => {}),
      (given) => {
        signal = given

        return new Promise((_resolve, reject) => {
          given.addEventListener("abort", () => reject(given.reason))
        })
      },
    )

    expect(await readiness.check()).toBe(false)

    const elapsed = performance.now() - start

    expect(elapsed).toBeGreaterThan(1_900)
    expect(elapsed).toBeLessThan(3_000)
    expect(signal?.aborted).toBe(true)
    expect(warn.mock.calls.map(([line]) => line)).toEqual(
      expect.arrayContaining([
        { store: "clickhouse", code: "DEADLINE_EXCEEDED" },
        { store: "postgres", code: "DEADLINE_EXCEEDED" },
      ]),
    )
  }, 10_000)

  it("opens the gate on a passing check and asks again after 5 seconds", async () => {
    let now = 0
    const postgres = vi.fn<StoreCheck>().mockResolvedValue(false)
    const readiness = createReadiness(
      { postgres },
      { warn },
      { now: () => now },
    )

    expect(await readiness.isOpen()).toBe(false)
    postgres.mockResolvedValue(true)
    // Closed, it asks at most once a second.
    now += 999
    expect(await readiness.isOpen()).toBe(false)
    expect(postgres).toHaveBeenCalledTimes(1)
    now += 1
    expect(await readiness.isOpen()).toBe(true)

    now += 4_999
    expect(await readiness.isOpen()).toBe(true)
    expect(postgres).toHaveBeenCalledTimes(2)

    now += 1
    expect(await readiness.isOpen()).toBe(true)
    expect(postgres).toHaveBeenCalledTimes(3)
  })

  it("closes the gate when a store says something is missing", async () => {
    let now = 0
    const clickhouse = vi.fn<StoreCheck>().mockResolvedValue(true)
    const readiness = createReadiness(
      { clickhouse },
      { warn },
      { now: () => now },
    )

    await readiness.isOpen()
    clickhouse.mockResolvedValue(false)
    now += 5_000
    expect(await readiness.isOpen()).toBe(false)

    // An outage does not open a closed gate.
    clickhouse.mockRejectedValue(new Error("down"))
    now += 1_000
    expect(await readiness.isOpen()).toBe(false)

    clickhouse.mockResolvedValue(true)
    now += 1_000
    expect(await readiness.isOpen()).toBe(true)
  })

  it("leaves the gate open when a store cannot answer", async () => {
    let now = 0
    const postgres = vi.fn<StoreCheck>().mockResolvedValue(true)
    const readiness = createReadiness(
      { postgres },
      { warn },
      { now: () => now },
    )

    await readiness.isOpen()
    postgres.mockRejectedValue(new Error("down"))
    now += 5_000
    expect(await readiness.isOpen()).toBe(true)
    expect(await readiness.check()).toBe(false)
  })

  it("shares a check that is under way", async () => {
    const postgres = vi.fn<StoreCheck>().mockResolvedValue(true)
    const readiness = create(postgres)

    await Promise.all([readiness.check(), readiness.isOpen()])

    expect(postgres).toHaveBeenCalledTimes(1)
  })
})

describe("GET /ready without reachable stores", () => {
  it("answers 503, while /health answers 200", async () => {
    const app = buildApp(
      loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" }),
    )
    const response = await ready(app)
    const health = await app.inject({ method: "GET", url: "/health" })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual(notReady)
    expect(health.statusCode).toBe(200)

    await app.close()
  }, 10_000)

  it("answers 503 after 2 seconds when the stores never answer", async () => {
    const sockets: Socket[] = []
    const silent = createServer((socket) => sockets.push(socket))

    silent.listen(0, "127.0.0.1")
    await once(silent, "listening")

    const { port } = silent.address() as AddressInfo
    const app = buildApp(
      loadConfig({
        CLICKHOUSE_URL: `http://127.0.0.1:${port}`,
        DATABASE_URL: `postgres://127.0.0.1:${port}/baliset`,
        LOG_LEVEL: "silent",
      }),
    )
    const start = performance.now()
    const response = await ready(app)
    const elapsed = performance.now() - start

    expect(response.statusCode).toBe(503)
    expect(elapsed).toBeGreaterThan(1_900)
    expect(elapsed).toBeLessThan(3_000)

    for (const socket of sockets) socket.destroy()
    await app.close()
    silent.close()
  }, 15_000)
})

describe.skipIf(!process.env["DATABASE_URL"])("GET /ready under load", () => {
  it("answers 200 while every insert connection is busy", async () => {
    const postgres = await withTempPostgres()
    const held: ServerResponse[] = []
    const clickhouse = await stubClickHouse((_request, response) => {
      if (held.length === 100)
        response.end() // subsequent discovery inserts
      else held.push(response)
    })
    const app = buildApp(
      loadConfig({
        CLICKHOUSE_URL: clickhouse.url,
        DATABASE_URL: postgres.url,
        LOG_LEVEL: "silent",
      }),
    )

    try {
      const { key } = await createApiKey(postgres.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      const batches = Promise.all(
        Array.from({ length: 100 }, () => batch(app, key)),
      )

      await vi.waitFor(() => expect(held).toHaveLength(100), 4_000)

      const response = await ready(app)

      for (const insert of held) insert.end()

      expect(response.statusCode).toBe(200)
      expect((await batches).map(({ statusCode }) => statusCode)).toEqual(
        Array.from({ length: 100 }, () => 200),
      )
    } finally {
      await app.close()
      clickhouse.close()
      await postgres.dispose()
    }
  }, 60_000)
})

const hasStores = process.env["DATABASE_URL"] && process.env["CLICKHOUSE_URL"]

describe.skipIf(!hasStores)("readiness with real stores", () => {
  let postgres: TempPostgres
  let clickhouse: TempClickHouse
  let app: FastifyInstance | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
    await postgres?.dispose()
    await clickhouse?.dispose()
  })

  async function start({ migrate = true } = {}) {
    ;[postgres, clickhouse] = await Promise.all([
      withTempPostgres({ migrate }),
      withTempClickHouse({ migrate }),
    ])
    app = buildApp(
      loadConfig({
        CLICKHOUSE_URL: clickhouse.url,
        DATABASE_URL: postgres.url,
        LOG_LEVEL: "silent",
      }),
    )

    return app
  }

  const createKey = async () =>
    (
      await createApiKey(postgres.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
    ).key

  const tables = async () => {
    const inPostgres = await sql<{ name: string }>`
      select table_name as name from information_schema.tables
      where table_schema = 'public'
    `.execute(postgres.db)
    const inClickHouse = await clickhouse.client.query({
      query: "SHOW TABLES",
      format: "JSONEachRow",
    })

    return [...inPostgres.rows, ...(await inClickHouse.json())]
  }

  it("answers 503 on empty databases and creates nothing in them", async () => {
    const service = await start({ migrate: false })
    const response = await ready(service)
    const refused = await batch(service, generateApiKey())

    expect(response.statusCode).toBe(503)
    expect(refused.statusCode).toBe(503)
    expect(refused.json()).toMatchObject({ code: "unavailable" })
    expect(refused.headers["retry-after"]).toBeDefined()
    expect(await tables()).toEqual([])

    // One migrated store is not enough: ClickHouse still has nothing.
    await migrateToLatest(postgres.db)
    expect((await ready(service)).statusCode).toBe(503)
  }, 60_000)

  it.each(["quarantined_events", "observed_events", "violations"])(
    "closes readiness when %s is missing",
    async (table) => {
      const service = await start()
      const key = await createKey()
      expect((await ready(service)).statusCode).toBe(200)
      await clickhouse.client.command({
        query: `RENAME TABLE ${table} TO unavailable`,
      })
      expect((await ready(service)).statusCode).toBe(503)
      expect((await batch(service, key)).statusCode).toBe(503)
    },
    60000,
  )

  it.each(["postgres", "clickhouse"])(
    "takes batches only while the last %s migration is applied",
    async (store) => {
      const service = await start()
      const key = await createKey()
      const last = migrationNames().at(-1)!
      let apply: () => Promise<unknown>
      let revert: () => Promise<unknown>

      if (store === "postgres") {
        const row = await sql<{ name: string; timestamp: string }>`
          select name, timestamp from kysely_migration order by name desc limit 1
        `.execute(postgres.db)
        const { name, timestamp } = row.rows[0]!

        revert = () =>
          sql`delete from kysely_migration where name = ${name}`.execute(
            postgres.db,
          )
        apply = () =>
          sql`insert into kysely_migration values (${name}, ${timestamp})`.execute(
            postgres.db,
          )
      } else {
        const result = await clickhouse.client.query({
          query: "SELECT * FROM schema_migrations WHERE name = {name: String}",
          query_params: { name: last },
          format: "JSONEachRow",
        })
        const rows = await result.json()

        revert = () =>
          clickhouse.client.command({
            query: "DELETE FROM schema_migrations WHERE name = {name: String}",
            query_params: { name: last },
          })
        apply = () =>
          clickhouse.client.insert({
            table: "schema_migrations",
            values: rows,
            format: "JSONEachRow",
          })
      }

      await revert()

      expect((await ready(service)).statusCode).toBe(503)
      expect((await batch(service, key)).statusCode).toBe(503)

      await apply()

      // A closed gate asks at most once a second.
      await new Promise((resolve) => setTimeout(resolve, 1_100))

      // Without a call to /ready in between.
      expect((await batch(service, key)).statusCode).toBe(200)
      expect((await ready(service)).json()).toEqual({ status: "ok" })

      await revert()

      // The check for /ready closes the gate again.
      expect((await ready(service)).statusCode).toBe(503)
      expect((await batch(service, key)).statusCode).toBe(503)
    },
    60_000,
  )
})
