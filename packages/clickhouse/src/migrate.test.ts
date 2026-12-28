import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ClickHouseClient } from "@clickhouse/client"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createClickHouse } from "./client"
import { migrateToLatest, migrationStatus, resetDatabase } from "./migrate"
import { migrationsDir, readMigrationFiles } from "./sql-files"
import { count, queryRows } from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]
const names = readMigrationFiles(migrationsDir).map((f) => f.name)

function tempSqlDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "baliset-migrate-"))
  cpSync(migrationsDir, dir, { recursive: true })
  return dir
}

async function tables(temp: TempDatabase): Promise<string[]> {
  const rows = await queryRows<{ name: string }>(
    temp.client,
    `SELECT name FROM system.tables WHERE database = '${temp.database}' ORDER BY name`,
  )
  return rows.map((r) => r.name)
}

describe("migration runner (no database)", () => {
  it("fails clearly on a missing migrations directory", async () => {
    const client = createClickHouse("http://u:p@127.0.0.1:1/x")
    await expect(
      migrateToLatest(client, { dir: "/nonexistent/baliset-sql" }),
    ).rejects.toThrow(/Migrations directory not found/)
    await client.close()
  })
})

describe.skipIf(!adminUrl)("migration runner", () => {
  let temp: TempDatabase
  const dirs: string[] = []
  beforeAll(async () => {
    temp = await withTempDatabase({ migrate: false })
  })
  afterAll(async () => {
    await temp.dispose()
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  function emptyDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "baliset-lock-"))
    dirs.push(dir)
    return dir
  }

  function twoFileDir(): string {
    const dir = emptyDir()
    writeFileSync(
      join(dir, "0001_first.sql"),
      "CREATE TABLE IF NOT EXISTS first (a UInt8) ENGINE = MergeTree ORDER BY a",
    )
    writeFileSync(
      join(dir, "0002_second.sql"),
      "CREATE TABLE IF NOT EXISTS second (a UInt8) ENGINE = MergeTree ORDER BY a",
    )
    return dir
  }

  // A client whose listed methods are replaced; the rest pass through.
  function wrap(
    client: ClickHouseClient,
    overrides: Partial<ClickHouseClient>,
  ): ClickHouseClient {
    return new Proxy(client, {
      get(target, prop) {
        if (prop in overrides) return Reflect.get(overrides, prop)
        const value: unknown = Reflect.get(target, prop)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }

  async function fresh(): Promise<TempDatabase> {
    return withTempDatabase({ migrate: false })
  }

  it("reports pending, applies all in order, then is a no-op", async () => {
    const t = await fresh()
    try {
      expect(await migrationStatus(t.client)).toEqual(
        names.map((name) => ({ name, applied: false })),
      )
      expect(await migrateToLatest(t.client)).toEqual(names)
      expect(await migrationStatus(t.client)).toEqual(
        names.map((name) => ({ name, applied: true })),
      )
      const found = await tables(t)
      for (const name of [
        "events",
        "identity_links",
        "identity_links_mv",
        "identity_overrides",
        "identity_mapping",
        "quarantined_events",
        "violations",
        "observed_events",
        "schema_migrations",
        "schema_migrations_lock",
      ]) {
        expect(found).toContain(name)
      }
      expect(await migrateToLatest(t.client)).toEqual([])
      expect(await count(t.client, "schema_migrations")).toBe(names.length)
      expect(await count(t.client, "schema_migrations_lock")).toBe(0)
    } finally {
      await t.dispose()
    }
  })

  it("treats an empty sql directory as up to date", async () => {
    const dir = mkdtempSync(join(tmpdir(), "baliset-empty-"))
    dirs.push(dir)
    expect(await migrateToLatest(temp.client, { dir })).toEqual([])
  })

  it("fails clearly when the database does not exist", async () => {
    const url = new URL(adminUrl ?? "")
    url.pathname = "/baliset_test_does_not_exist"
    const client = createClickHouse(url.toString())
    try {
      await expect(migrateToLatest(client)).rejects.toThrow(
        /database does not exist.*reset/,
      )
    } finally {
      await client.close()
    }
  })

  describe("drift", () => {
    it("refuses an edited applied file and applies nothing", async () => {
      const t = await fresh()
      try {
        const dir = tempSqlDir()
        dirs.push(dir)
        const [first] = names
        await migrateToLatest(t.client, { dir })
        // Edit an applied file and add a new pending one.
        writeFileSync(join(dir, first ?? ""), "-- edited\nSELECT 1\n")
        writeFileSync(
          join(dir, "9999_extra.sql"),
          "CREATE TABLE IF NOT EXISTS extra (a UInt8) ENGINE = MergeTree ORDER BY a",
        )
        const recorded = (
          await queryRows<{ checksum: string }>(
            t.client,
            `SELECT checksum FROM schema_migrations WHERE name = '${first}'`,
          )
        )[0]?.checksum
        const error = await migrateToLatest(t.client, { dir }).catch(
          (e: unknown) => e,
        )
        expect(error).toBeInstanceOf(Error)
        const message = (error as Error).message
        expect(message).toContain(first)
        expect(message).toContain(recorded ?? "no recorded checksum")
        expect(message).toContain(
          readMigrationFiles(dir).find((f) => f.name === first)?.checksum ?? "",
        )
        expect(await tables(t)).not.toContain("extra")
        expect(await count(t.client, "schema_migrations")).toBe(names.length)
        expect(await count(t.client, "schema_migrations_lock")).toBe(0)
      } finally {
        await t.dispose()
      }
    })

    it("refuses a recorded migration whose file is missing", async () => {
      const t = await fresh()
      try {
        const dir = tempSqlDir()
        dirs.push(dir)
        await migrateToLatest(t.client, { dir })
        rmSync(join(dir, names[4] ?? ""))
        await expect(migrateToLatest(t.client, { dir })).rejects.toThrow(
          new RegExp(`${names[4]}.*missing`),
        )
      } finally {
        await t.dispose()
      }
    })
  })

  it("re-runs cleanly when a statement ran but was never recorded", async () => {
    const t = await fresh()
    try {
      const first = readMigrationFiles(migrationsDir)[0]
      await t.client.command({ query: first?.sql ?? "" })
      expect(await migrateToLatest(t.client)).toEqual(names)
      const columns = await queryRows<{ name: string }>(
        t.client,
        `SELECT name FROM system.columns WHERE database = '${t.database}' AND table = 'events' ORDER BY position`,
      )
      expect(columns.map((c) => c.name)).toEqual([
        "project_id",
        "environment",
        "event_id",
        "event_name",
        "timestamp",
        "received_at",
        "distinct_id",
        "anonymous_id",
        "session_id",
        "properties",
        "user_properties",
        "groups",
        "context",
        "plan_version",
      ])
    } finally {
      await t.dispose()
    }
  })

  describe("lock", () => {
    it("never applies a migration twice with two concurrent runs", async () => {
      const t = await fresh()
      try {
        const results = await Promise.allSettled([
          migrateToLatest(t.client),
          migrateToLatest(t.client),
        ])
        const applied = results.filter(
          (r) => r.status === "fulfilled" && r.value.length > 0,
        )
        expect(applied).toHaveLength(1)
        for (const r of results) {
          if (r.status === "rejected") {
            expect((r.reason as Error).message).toMatch(
              /another migration run holds the lock/,
            )
          }
        }
        const rows = await queryRows<{ name: string; n: string }>(
          t.client,
          "SELECT name, count() AS n FROM schema_migrations GROUP BY name",
        )
        expect(rows).toHaveLength(names.length)
        expect(rows.every((r) => Number(r.n) === 1)).toBe(true)
        expect(await count(t.client, "schema_migrations_lock")).toBe(0)
      } finally {
        await t.dispose()
      }
    })

    it("ignores an expired lock row", async () => {
      const t = await fresh()
      try {
        await migrateToLatest(t.client, {
          dir: emptyDir(),
        })
        await t.client.command({
          query:
            "INSERT INTO schema_migrations_lock (holder, acquired_at, expires_at) SELECT 'dead', now64(3) - 20, now64(3) - 10",
        })
        expect(await migrateToLatest(t.client)).toEqual(names)
      } finally {
        await t.dispose()
      }
    })

    it("fails on a live foreign lock and leaves its row alone", async () => {
      const t = await fresh()
      try {
        await migrateToLatest(t.client, {
          dir: emptyDir(),
        })
        await t.client.command({
          query:
            "INSERT INTO schema_migrations_lock (holder, acquired_at, expires_at) SELECT 'other', now64(3) - 5, now64(3) + 600",
        })
        await expect(migrateToLatest(t.client)).rejects.toThrow(
          /another migration run holds the lock/,
        )
        await expect(migrateToLatest(t.client)).rejects.toThrow(
          /wait for the other run to finish.*up to 10 minutes.*expires by itself/is,
        )
        await expect(
          migrateToLatest(t.client, { lockTtlMs: 90_000 }),
        ).rejects.toThrow(/up to 90 seconds/)
        expect(await count(t.client, "schema_migrations")).toBe(0)
        const left = await queryRows<{ holder: string }>(
          t.client,
          "SELECT holder FROM schema_migrations_lock",
        )
        expect(left).toEqual([{ holder: "other" }])
      } finally {
        await t.dispose()
      }
    })

    it("stops when its own lock expires mid-run", async () => {
      const t = await fresh()
      try {
        const dir = mkdtempSync(join(tmpdir(), "baliset-slow-"))
        dirs.push(dir)
        // The first statement outlives the 1.5 s lock ttl.
        writeFileSync(
          join(dir, "0001_slow.sql"),
          "CREATE TABLE IF NOT EXISTS slow ENGINE = MergeTree ORDER BY a AS SELECT sleep(3) AS a",
        )
        writeFileSync(
          join(dir, "0002_next.sql"),
          "CREATE TABLE IF NOT EXISTS next (a UInt8) ENGINE = MergeTree ORDER BY a",
        )
        await expect(
          migrateToLatest(t.client, { dir, lockTtlMs: 1500 }),
        ).rejects.toThrow(/Lost the migration lock before recording 0001/)
        expect(await tables(t)).not.toContain("next")
        // The slow statement ran but was never recorded.
        expect(await tables(t)).toContain("slow")
        expect(await count(t.client, "schema_migrations")).toBe(0)
      } finally {
        await t.dispose()
      }
    }, 20_000)

    it("stops before applying the next file when the lock is lost between files", async () => {
      const t = await fresh()
      try {
        const dir = twoFileDir()
        // Drop every lock row right after 0001 is recorded.
        const client = wrap(t.client, {
          insert: async (...args) => {
            const result = await t.client.insert(...args)
            await t.client.command({
              query: "DELETE FROM schema_migrations_lock WHERE 1",
            })
            return result
          },
        })
        await expect(migrateToLatest(client, { dir })).rejects.toThrow(
          /Lost the migration lock before applying 0002/,
        )
        expect(await tables(t)).not.toContain("second")
        expect(await count(t.client, "schema_migrations")).toBe(1)
      } finally {
        await t.dispose()
      }
    })

    it("keeps the migration error when releasing the lock also fails", async () => {
      const t = await fresh()
      try {
        const dir = emptyDir()
        writeFileSync(
          join(dir, "0001_bad.sql"),
          "CREATE TABLE IF NOT EXISTS bad (a NoSuchType) ENGINE = Memory",
        )
        const client = wrap(t.client, {
          command: async (params) => {
            if (params.query.startsWith("DELETE FROM schema_migrations_lock")) {
              throw new Error("cleanup failed")
            }
            return t.client.command(params)
          },
        })
        const error = await migrateToLatest(client, { dir }).catch(
          (e: unknown) => e,
        )
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).not.toContain("cleanup failed")
        expect((error as Error).message).toMatch(/NoSuchType|bad|Unknown/i)
      } finally {
        await t.dispose()
      }
    })
  })

  it("reset drops and recreates the database, then migrates", async () => {
    const t = await fresh()
    try {
      await migrateToLatest(t.client)
      await t.client.command({
        query:
          "INSERT INTO identity_overrides (project_id, anonymous_id, distinct_id) VALUES (generateUUIDv4(), 'a', 'b')",
      })
      await t.client.command({
        query: "CREATE TABLE leftover (a UInt8) ENGINE = Memory",
      })
      const url = new URL(adminUrl ?? "")
      url.pathname = `/${t.database}`
      expect(await resetDatabase(url.toString())).toEqual(names)
      expect(await count(t.client, "identity_overrides")).toBe(0)
      expect(await tables(t)).not.toContain("leftover")
      expect(await count(t.client, "schema_migrations")).toBe(names.length)
    } finally {
      await t.dispose()
    }
  })

  it("reset refuses a production environment", async () => {
    await expect(
      resetDatabase("http://u:p@127.0.0.1:8123/baliset", {
        env: { NODE_ENV: "production" },
        allowNonLocal: true,
      }),
    ).rejects.toThrow(/NODE_ENV=production/)
  })
})
