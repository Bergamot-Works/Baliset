import type { ClickHouseClient } from "@clickhouse/client"

import { migrationsDir, readMigrationFiles } from "./sql-files"

// A bundle ships without the sql directory, so its build replaces this with the
// result of migrationNames() (esbuild `define`, see apps/ingest/build.ts).
declare const __CLICKHOUSE_MIGRATION_NAMES__: string[] | undefined

/** The names of the migrations this build expects, in order. */
export function migrationNames(): string[] {
  return typeof __CLICKHOUSE_MIGRATION_NAMES__ === "undefined"
    ? readMigrationFiles(migrationsDir).map((file) => file.name)
    : __CLICKHOUSE_MIGRATION_NAMES__
}

const UNKNOWN_TABLE = "60"

/**
 * Whether every migration of this build is applied. Reads only, unlike
 * migrationStatus. Throws when ClickHouse cannot answer.
 */
export async function allMigrationsApplied(
  client: ClickHouseClient,
  { abort_signal }: { abort_signal?: AbortSignal } = {},
): Promise<boolean> {
  // The client only listens for a later abort, not for one that happened.
  abort_signal?.throwIfAborted()
  try {
    const result = await client.query({
      query: "SELECT name FROM schema_migrations",
      format: "JSONEachRow",
      abort_signal,
    })
    const rows = await result.json<{ name: string }>()
    const applied = new Set(rows.map((row) => row.name))
    return migrationNames().every((name) => applied.has(name))
  } catch (error) {
    if ((error as { code?: unknown }).code === UNKNOWN_TABLE) return false
    throw error
  }
}
