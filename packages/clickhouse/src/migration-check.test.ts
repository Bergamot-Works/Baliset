import type { ClickHouseClient } from "@clickhouse/client"
import { afterEach, describe, expect, it } from "vitest"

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

  it("throws when ClickHouse cannot be asked", async () => {
    temp = await withTempDatabase()
    const abort_signal = AbortSignal.abort()
    await expect(
      allMigrationsApplied(temp.client, { abort_signal }),
    ).rejects.toThrow()
  })
})
