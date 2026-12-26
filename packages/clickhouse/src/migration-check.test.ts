import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"

import type { ClickHouseClient } from "@clickhouse/client"
import { afterEach, describe, expect, it } from "vitest"

import { createClickHouse } from "./client"
import { migrateToLatest } from "./migrate"
import {
  allMigrationsApplied,
  migrationNames,
  TABLE_NAMES,
} from "./migration-check"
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

  it("expects every table and view that the migrations create", async () => {
    temp = await withTempDatabase()
    const created = (await tables(temp.client)) as { name: string }[]

    // The other two are the migrator's own.
    expect(created.map((row) => row.name).sort()).toEqual(
      [...TABLE_NAMES, "schema_migrations", "schema_migrations_lock"].sort(),
    )
  })

  it.each(TABLE_NAMES)("is false when %s is gone", async (name) => {
    temp = await withTempDatabase()
    await temp.client.command({ query: `DROP TABLE ${name}` })
    expect(await allMigrationsApplied(temp.client)).toBe(false)
  })

  it.each([
    [
      "events",
      "CREATE TABLE events (project_id UUID) ENGINE = MergeTree ORDER BY tuple()",
    ],
    [
      "identity_links_mv",
      "CREATE TABLE identity_links_mv (project_id UUID) ENGINE = MergeTree ORDER BY tuple()",
    ],
    [
      "identity_links_mv",
      "CREATE MATERIALIZED VIEW identity_links_mv TO identity_overrides AS SELECT project_id FROM events",
    ],
    [
      "identity_links_mv",
      "CREATE MATERIALIZED VIEW identity_links_mv TO identity_links AS SELECT project_id FROM identity_overrides",
    ],
  ])("is false when %s is something else: %s", async (name, query) => {
    temp = await withTempDatabase()
    await temp.client.command({ query: `DROP TABLE ${name}` })
    await temp.client.command({ query })
    expect(await allMigrationsApplied(temp.client)).toBe(false)
  })

  it.each([
    ["reads", "TO identity_links AS SELECT project_id FROM other.events"],
    ["writes", "TO other.identity_links AS SELECT project_id FROM events"],
  ])("is false when the view %s in another database", async (_what, clause) => {
    temp = await withTempDatabase()
    const other = await withTempDatabase()

    try {
      await temp.client.command({ query: "DROP TABLE identity_links_mv" })
      await temp.client.command({
        query: `CREATE MATERIALIZED VIEW identity_links_mv ${clause.replace("other", other.database)}`,
      })
      expect(await allMigrationsApplied(temp.client)).toBe(false)
    } finally {
      await other.dispose()
    }
  })

  // The identity objects as they were before environments: the records and the
  // engines are the same, but links would be shared between environments.
  it.each([
    [
      "identity_links",
      "CREATE TABLE identity_links (project_id UUID, anonymous_id String COMMENT 'no `environment` yet') ENGINE = AggregatingMergeTree ORDER BY (project_id, anonymous_id)",
    ],
    [
      "identity_overrides",
      "CREATE TABLE identity_overrides (project_id UUID) ENGINE = MergeTree ORDER BY tuple()",
    ],
    [
      "identity_mapping",
      "CREATE VIEW identity_mapping AS SELECT project_id FROM identity_links",
    ],
  ])("is false when %s has no environment column", async (name, query) => {
    temp = await withTempDatabase()
    await temp.client.command({ query: `DROP TABLE ${name}` })
    await temp.client.command({ query })
    expect(await allMigrationsApplied(temp.client)).toBe(false)
  })

  // The name goes into the patterns that match the view.
  it("is true in a database whose name has pattern characters", async () => {
    const name = `baliset_test_a+(b)_${process.pid}`
    const url = new URL(adminUrl!)
    const admin = createClickHouse(adminUrl!)
    url.pathname = `/${name}`
    await admin.command({ query: `CREATE DATABASE \`${name}\`` })
    const client = createClickHouse(url.toString())

    try {
      await migrateToLatest(client)
      expect(await allMigrationsApplied(client)).toBe(true)
    } finally {
      await client.close()
      await admin.command({ query: `DROP DATABASE \`${name}\`` })
      await admin.close()
    }
  })

  it("throws when the signal is already aborted", async () => {
    temp = await withTempDatabase()
    const abort_signal = AbortSignal.abort()
    await expect(
      allMigrationsApplied(temp.client, { abort_signal }),
    ).rejects.toThrow()
  })
})
