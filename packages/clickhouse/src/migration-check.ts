import type { ClickHouseClient, ResultSet } from "@clickhouse/client"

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

// The tables and views of the migrations, with their engines. Checked as well as
// their records, which can outlive them in a partial restore.
const ENGINES = {
  events: "ReplacingMergeTree",
  quarantined_events: "ReplacingMergeTree",
  violations: "SummingMergeTree",
  observed_events: "AggregatingMergeTree",
  identity_links: "AggregatingMergeTree",
  identity_links_mv: "MaterializedView",
  identity_mapping: "View",
  identity_overrides: "MergeTree",
}

export const TABLE_NAMES = Object.keys(ENGINES)

// The records, and the objects that are what they should be. A cluster has
// Replicated or Shared forms of the engines. The materialized view has to read
// events and write identity_links of this database, or no links are made.
// The identity objects have to have environments, which 0002 to 0005 did not at
// first: such a database records the same names, and would share links between
// them.
const PRESENT = `SELECT name FROM schema_migrations
  UNION ALL
  SELECT name FROM system.tables
  WHERE database = currentDatabase()
    AND (name, replaceRegexpOne(engine, '^(Replicated|Shared)', '')) IN (
      ${Object.entries(ENGINES)
        .map(([name, engine]) => `('${name}', '${engine}')`)
        .join(", ")})
    AND (name NOT IN ('identity_links', 'identity_mapping', 'identity_overrides')
      OR name IN (
        SELECT table FROM system.columns
        WHERE database = currentDatabase() AND name = 'environment'))
    AND (name != 'identity_links_mv'
      OR match(create_table_query,
        concat(' TO \`?', regexpQuoteMeta(currentDatabase()), '\`?\\.identity_links '))
      AND match(create_table_query,
        concat(' FROM \`?', regexpQuoteMeta(currentDatabase()), '\`?\\.events([ )]|$)')))`

const UNKNOWN_TABLE = "60"

// The client drops its abort listener once the response headers are in, so the
// body needs one of its own.
async function readNames(
  result: ResultSet<"JSONEachRow">,
  signal?: AbortSignal,
): Promise<Set<string>> {
  let onAbort = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal?.reason)
      result.close()
    }
  })
  signal?.addEventListener("abort", onAbort)
  try {
    if (signal?.aborted) onAbort()
    const rows = await Promise.race([aborted, result.json<{ name: string }>()])
    return new Set(rows.map((row) => row.name))
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * Whether every migration of this build is applied, and every table and view is
 * there. Reads only, unlike migrationStatus. Throws when ClickHouse cannot
 * answer, or on an abort.
 */
export async function allMigrationsApplied(
  client: ClickHouseClient,
  { abort_signal }: { abort_signal?: AbortSignal } = {},
): Promise<boolean> {
  // The client only listens for a later abort, not for one that happened.
  abort_signal?.throwIfAborted()
  try {
    const result = await client.query({
      query: PRESENT,
      format: "JSONEachRow",
      abort_signal,
    })
    const present = await readNames(result, abort_signal)
    return [...migrationNames(), ...TABLE_NAMES].every((name) =>
      present.has(name),
    )
  } catch (error) {
    if ((error as { code?: unknown }).code === UNKNOWN_TABLE) return false
    throw error
  }
}
