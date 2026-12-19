import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"

import type { ClickHouseClient } from "@clickhouse/client"

import { createClickHouse } from "./client"
import { assertResetAllowed, databaseFromUrl } from "./reset-guard"
import {
  type MigrationFile,
  migrationsDir,
  readMigrationFiles,
} from "./sql-files"

// The lock is never renewed: a single statement that runs longer than the ttl
// lets the lock expire, so another runner may overlap it. The ownership checks
// below stop the slow runner at its next step, not mid-statement. A statement
// that outlives the ttl still succeeds but is then not recorded; re-running
// `up` records it (idempotent DDL).
export const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000

export interface MigrateOptions {
  dir?: string
  lockTtlMs?: number
}

export interface MigrationState {
  name: string
  applied: boolean
}

interface AppliedRow {
  name: string
  checksum: string
}

const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations
(
    name String,
    checksum String,
    applied_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = MergeTree
ORDER BY name`

const LOCK_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations_lock
(
    holder String,
    acquired_at DateTime64(3, 'UTC') DEFAULT now64(3),
    expires_at DateTime64(3, 'UTC')
)
ENGINE = MergeTree
ORDER BY (acquired_at, holder)`

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error as { code: unknown }
    return typeof code === "string" ? code : undefined
  }
  return undefined
}

function isMissingDatabase(error: unknown): boolean {
  return (
    errorCode(error) === "81" ||
    (error instanceof Error && /UNKNOWN_DATABASE/.test(error.message))
  )
}

async function rows<T>(client: ClickHouseClient, query: string): Promise<T[]> {
  const result = await client.query({ query, format: "JSONEachRow" })
  return result.json<T>()
}

function loadFiles(dir: string): MigrationFile[] {
  if (!existsSync(dir)) {
    throw new Error(`Migrations directory not found: ${dir}`)
  }
  return readMigrationFiles(dir)
}

async function createTable(
  client: ClickHouseClient,
  query: string,
): Promise<void> {
  try {
    await client.command({ query })
  } catch (error) {
    // Two runners creating the same table at once: the loser sees 57
    // (TABLE_ALREADY_EXISTS), which is the outcome we wanted.
    if (errorCode(error) !== "57") throw error
  }
}

async function ensureTables(client: ClickHouseClient): Promise<void> {
  try {
    await createTable(client, MIGRATIONS_TABLE)
    await createTable(client, LOCK_TABLE)
  } catch (error) {
    if (isMissingDatabase(error)) {
      throw new Error(
        "ClickHouse database does not exist: create it, or run `reset` (local databases only)",
        { cause: error },
      )
    }
    throw error
  }
}

async function appliedRows(client: ClickHouseClient): Promise<AppliedRow[]> {
  return rows<AppliedRow>(
    client,
    "SELECT name, checksum FROM schema_migrations ORDER BY name",
  )
}

// Refuses (applies nothing) if an applied file was edited or has gone missing.
function assertNoDrift(applied: AppliedRow[], files: MigrationFile[]): void {
  const byName = new Map(files.map((f) => [f.name, f]))
  for (const row of applied) {
    const file = byName.get(row.name)
    if (!file) {
      throw new Error(
        `Migration ${row.name} is recorded as applied but its file is missing`,
      )
    }
    if (file.checksum !== row.checksum) {
      throw new Error(
        `Migration ${row.name} was changed after it was applied (recorded checksum ${row.checksum}, file checksum ${file.checksum}). Ship a new migration instead of editing an applied one`,
      )
    }
  }
}

const LOCK_HELD = "another migration run holds the lock"

// Expiring lock rows in schema_migrations_lock (ClickHouse has no advisory
// locks). The holder with the earliest live (acquired_at, holder) wins.
async function firstLiveHolder(
  client: ClickHouseClient,
): Promise<string | undefined> {
  const [first] = await rows<{ holder: string }>(
    client,
    "SELECT holder FROM schema_migrations_lock WHERE expires_at > now64(3) ORDER BY acquired_at, holder LIMIT 1",
  )
  return first?.holder
}

async function deleteLockRow(
  client: ClickHouseClient,
  holder: string,
): Promise<void> {
  await client.command({
    query: "DELETE FROM schema_migrations_lock WHERE holder = {holder:String}",
    query_params: { holder },
    clickhouse_settings: { lightweight_deletes_sync: "2" },
  })
}

async function assertHoldsLock(
  client: ClickHouseClient,
  holder: string,
  step: string,
): Promise<void> {
  if ((await firstLiveHolder(client)) !== holder) {
    throw new Error(
      `Lost the migration lock before ${step} (${LOCK_HELD}, or the lock expired); stopping`,
    )
  }
}

function formatDuration(ms: number): string {
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
  }
  const seconds = Math.ceil(ms / 1000)
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`
}

async function acquireLock(
  client: ClickHouseClient,
  ttlMs: number,
): Promise<string> {
  const holder = randomUUID()
  await client.command({
    query:
      "INSERT INTO schema_migrations_lock (holder, expires_at) SELECT {holder:String}, now64(3) + toIntervalMillisecond({ttl:UInt64})",
    query_params: { holder, ttl: ttlMs },
  })
  try {
    if ((await firstLiveHolder(client)) === holder) return holder
  } catch (error) {
    await deleteLockRow(client, holder).catch(() => undefined)
    throw error
  }
  await deleteLockRow(client, holder)
  throw new Error(
    `${LOCK_HELD}; nothing was applied. Wait for the other run to finish and try again. A run that was interrupted leaves its lock in place for up to ${formatDuration(ttlMs)}, then the lock expires by itself`,
  )
}

export async function migrateToLatest(
  client: ClickHouseClient,
  { dir = migrationsDir, lockTtlMs = DEFAULT_LOCK_TTL_MS }: MigrateOptions = {},
): Promise<string[]> {
  const files = loadFiles(dir)
  await ensureTables(client)
  const holder = await acquireLock(client, lockTtlMs)
  const result: string[] = []
  try {
    // Read after taking the lock: another runner may have finished meanwhile.
    const applied = await appliedRows(client)
    assertNoDrift(applied, files)
    const done = new Set(applied.map((r) => r.name))
    const pending = files.filter((f) => !done.has(f.name))
    for (const file of pending) {
      // Two runners can both think they hold the lock if their inserts race
      // (the earlier acquired_at can commit later), and a lock can expire. So
      // ownership is re-checked before the statement and again right before
      // recording it. This narrows the windows but does not close them: a
      // runner can still lose the lock between a check and the next call. The
      // DDL is idempotent; the worst case is a statement run twice and,
      // rarely, a duplicate schema_migrations row, which the runner and
      // status tolerate (they treat applied names as a set).
      await assertHoldsLock(client, holder, `applying ${file.name}`)
      await client.command({ query: file.sql })
      await assertHoldsLock(client, holder, `recording ${file.name}`)
      await client.insert({
        table: "schema_migrations",
        values: [{ name: file.name, checksum: file.checksum }],
        format: "JSONEachRow",
      })
      result.push(file.name)
    }
  } catch (error) {
    // Cleanup must not hide the original failure.
    await deleteLockRow(client, holder).catch(() => undefined)
    throw error
  }
  await deleteLockRow(client, holder)
  return result
}

export async function migrationStatus(
  client: ClickHouseClient,
  { dir = migrationsDir }: MigrateOptions = {},
): Promise<MigrationState[]> {
  const files = loadFiles(dir)
  await ensureTables(client)
  const done = new Set((await appliedRows(client)).map((r) => r.name))
  return files.map((f) => ({ name: f.name, applied: done.has(f.name) }))
}

// Drops and recreates the database in url, then applies every migration.
// Needs an admin connection to a different database (default) because the
// target is dropped.
export async function resetDatabase(
  url: string,
  options: MigrateOptions & {
    env?: Record<string, string | undefined>
    allowNonLocal?: boolean
  } = {},
): Promise<string[]> {
  const { env = process.env, allowNonLocal = false, ...migrate } = options
  assertResetAllowed({ url, env, allowNonLocal })
  const database = databaseFromUrl(url)
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
  const adminUrl = new URL(url)
  adminUrl.pathname = "/default"
  const admin = createClickHouse(adminUrl.toString())
  try {
    await admin.command({ query: `DROP DATABASE IF EXISTS \`${database}\`` })
    await admin.command({ query: `CREATE DATABASE \`${database}\`` })
  } finally {
    await admin.close()
  }
  const client = createClickHouse(url)
  try {
    return await migrateToLatest(client, migrate)
  } finally {
    await client.close()
  }
}
