import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"

import type { ClickHouseClient } from "@clickhouse/client"
import { afterEach, describe, expect, it } from "vitest"

import { createClickHouse } from "./client"
import { migrateToLatest } from "./migrate"
import { allMigrationsApplied, migrationNames } from "./migration-check"
import { migrationsDir, readMigrationFiles } from "./sql-files"
import { queryRows } from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]

const tables = (client: ClickHouseClient) =>
  queryRows(
    client,
    "SELECT name FROM system.tables WHERE database = currentDatabase()",
  )

it("expects every file in sql/", () => {
  expect(migrationNames()).toEqual(
    readMigrationFiles(migrationsDir).map((f) => f.name),
  )
})

describe("allMigrationsApplied (stub server)", () => {
  async function check(listener: RequestListener, abort_signal?: AbortSignal) {
    const server = createServer(listener)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const client = createClickHouse(`http://127.0.0.1:${port}`, {
      logging: false,
      requestTimeoutMs: 4_000,
    })
    try {
      return await allMigrationsApplied(client, { abort_signal })
    } finally {
      await client.close()
      server.closeAllConnections()
      server.close()
    }
  }

  it.each<[string, RequestListener]>([
    ["never answers", () => undefined],
    [
      "stalls in the body",
      (_request, response) => {
        response.writeHead(200)
        response.write('{"name":"0001_events.sql"}\n')
      },
    ],
  ])("stops at the signal when the server %s", async (_label, listener) => {
    const started = Date.now()
    await expect(check(listener, AbortSignal.timeout(300))).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it("throws when the server answers with another error", async () => {
    await expect(
      check((_request, response) => {
        response.writeHead(500)
        response.end(
          "Code: 241. DB::Exception: Memory. (MEMORY_LIMIT_EXCEEDED)",
        )
      }),
    ).rejects.toMatchObject({ code: "241" })
  })

  it("throws when the server is unreachable", async () => {
    const client = createClickHouse("http://127.0.0.1:1", { logging: false })
    try {
      await expect(allMigrationsApplied(client)).rejects.toMatchObject({
        code: "ECONNREFUSED",
      })
    } finally {
      await client.close()
    }
  })
})

describe.skipIf(!adminUrl)("allMigrationsApplied", () => {
  let temp: TempDatabase | undefined

  afterEach(async () => {
    await temp?.dispose()
    temp = undefined
  })

  it("is false on an empty database and creates no tables", async () => {
    temp = await withTempDatabase({ migrate: false })
    expect(await allMigrationsApplied(temp.client)).toBe(false)
    expect(await tables(temp.client)).toEqual([])
  })

  it("is true once every migration is applied, also with a newer one", async () => {
    temp = await withTempDatabase()
    expect(await allMigrationsApplied(temp.client)).toBe(true)
    await temp.client.insert({
      table: "schema_migrations",
      values: [{ name: "9999_newer.sql", checksum: "x" }],
      format: "JSONEachRow",
    })
    expect(await allMigrationsApplied(temp.client)).toBe(true)
  })

  it("is false when one migration is missing", async () => {
    temp = await withTempDatabase({ migrate: false })
    await migrateToLatest(temp.client)
    await temp.client.command({
      query:
        "DELETE FROM schema_migrations WHERE name = '0003_identity_links_mv.sql'",
      clickhouse_settings: { lightweight_deletes_sync: "2" },
    })
    expect(await allMigrationsApplied(temp.client)).toBe(false)
  })

  it("throws when the signal is already aborted", async () => {
    temp = await withTempDatabase()
    const abort_signal = AbortSignal.abort()
    await expect(
      allMigrationsApplied(temp.client, { abort_signal }),
    ).rejects.toThrow()
  })
})
