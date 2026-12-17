import { type ClickHouseClient, createClient } from "@clickhouse/client"

import {
  candidateDdl,
  CANDIDATES,
  type DictionaryCredentials,
  identityDictionaryDdl,
  identityLinksDdl,
  identityMappingViewDdl,
  identityOverridesDdl,
  metaDdl,
  q,
  TRUTH_TABLE,
  truthDdl,
} from "./candidates"
import { generateBatches, type GeneratorParams } from "./generator"

export const BENCH_PREFIX = "baliset_bench"

// Long timeouts: loading, OPTIMIZE and large queries can run for minutes.
export function createBenchClient(url: string): ClickHouseClient {
  return createClient({ url, request_timeout: 3_600_000 })
}

// The loader drops and recreates its database, so refuse any other name.
export function assertBenchDatabase(name: string): void {
  if (!new RegExp(`^${BENCH_PREFIX}[A-Za-z0-9_]*$`).test(name)) {
    throw new Error(
      `Refusing database "${name}": benchmark databases must match ${BENCH_PREFIX}[A-Za-z0-9_]*`,
    )
  }
}

export async function dropBenchDatabase(
  client: ClickHouseClient,
  database: string,
): Promise<void> {
  assertBenchDatabase(database)
  await client.command({ query: `DROP DATABASE IF EXISTS ${q(database)}` })
}

// Drops every baliset_bench* database and nothing else. A narrower prefix
// (still starting with baliset_bench) limits it further.
export async function cleanBenchDatabases(
  client: ClickHouseClient,
  prefix: string = BENCH_PREFIX,
): Promise<string[]> {
  assertBenchDatabase(prefix)
  const result = await client.query({
    query: `SELECT name FROM system.databases WHERE startsWith(name, {prefix:String})`,
    query_params: { prefix },
    format: "JSONEachRow",
  })
  const names = (await result.json<{ name: string }>()).map((r) => r.name)
  const dropped: string[] = []
  for (const name of names) {
    // Guards names such as "baliset_bench-x" that match the prefix only.
    assertBenchDatabase(name)
    await dropBenchDatabase(client, name)
    dropped.push(name)
  }
  return dropped
}

export interface TableStat {
  table: string
  rows: number
  parts: number
  compressedBytes: number
  uncompressedBytes: number
}

export async function tableStats(
  client: ClickHouseClient,
  database: string,
): Promise<TableStat[]> {
  assertBenchDatabase(database)
  const result = await client.query({
    query: `SELECT table, sum(rows) AS rows, count() AS parts,
        sum(data_compressed_bytes) AS compressed, sum(data_uncompressed_bytes) AS uncompressed
      FROM system.parts
      WHERE database = {database:String} AND active
      GROUP BY table ORDER BY table`,
    query_params: { database },
    format: "JSONEachRow",
  })
  const rows = await result.json<{
    table: string
    rows: string
    parts: string
    compressed: string
    uncompressed: string
  }>()
  return rows.map((r) => ({
    table: r.table,
    rows: Number(r.rows),
    parts: Number(r.parts),
    compressedBytes: Number(r.compressed),
    uncompressedBytes: Number(r.uncompressed),
  }))
}

export async function rowCount(
  client: ClickHouseClient,
  database: string,
  table: string,
): Promise<number> {
  const stats = await tableStats(client, database)
  return stats.find((s) => s.table === table)?.rows ?? 0
}

// User and password from the connection URL, for the dictionary source.
export function dictionaryCredentials(
  url: string,
): DictionaryCredentials | undefined {
  const parsed = new URL(url)
  if (!parsed.username) return undefined
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  }
}

export interface LoadSummary {
  database: string
  uniqueEvents: number
  retryRows: number
  links: number
  dictionaryLayout: string
  stats: TableStat[]
}

async function insert(
  client: ClickHouseClient,
  database: string,
  table: string,
  values: unknown[],
): Promise<void> {
  await client.insert({
    table: `${q(database)}.${q(table)}`,
    values,
    format: "JSONEachRow",
  })
}

export async function loadBench(
  client: ClickHouseClient,
  params: GeneratorParams,
  database: string,
  log: (message: string) => void = () => undefined,
  credentials?: DictionaryCredentials,
): Promise<LoadSummary> {
  assertBenchDatabase(database)
  await client.command({ query: `DROP DATABASE IF EXISTS ${q(database)}` })
  await client.command({ query: `CREATE DATABASE ${q(database)}` })
  for (const c of CANDIDATES) {
    await client.command({ query: candidateDdl(database, c) })
  }
  // Merges stay off while loading so duplicates survive for the "unmerged"
  // measurements; settle() turns them back on.
  await stopMerges(
    client,
    database,
    CANDIDATES.map((c) => c.name),
  )
  for (const ddl of [
    truthDdl(database),
    identityLinksDdl(database),
    identityOverridesDdl(database),
    identityMappingViewDdl(database),
    metaDdl(database),
  ]) {
    await client.command({ query: ddl })
  }
  await insert(client, database, "bench_meta", [
    { key: "params", value: JSON.stringify(params) },
  ])

  let uniqueEvents = 0
  let retryRows = 0
  let links = 0
  for (const batch of generateBatches(params)) {
    if (batch.kind === "events") {
      // Same rows into every candidate and the truth table, one insert each.
      await Promise.all([
        ...CANDIDATES.map((c) => insert(client, database, c.name, batch.rows)),
        insert(client, database, TRUTH_TABLE, batch.rows),
      ])
      uniqueEvents += batch.rows.length
      log(`loaded ${uniqueEvents} unique events`)
    } else if (batch.kind === "retries") {
      // Separate inserts, so retries land in their own parts.
      await Promise.all(
        CANDIDATES.map((c) => insert(client, database, c.name, batch.rows)),
      )
      retryRows += batch.rows.length
    } else {
      await insert(client, database, "identity_links_bench", batch.rows)
      links += batch.rows.length
    }
  }
  try {
    await client.command({
      query: identityDictionaryDdl(database, credentials),
    })
  } catch (error) {
    // The server may echo the statement, which contains the password.
    const message = error instanceof Error ? error.message : String(error)
    // eslint-disable-next-line preserve-caught-error -- the cause echoes the password
    throw new Error(
      credentials?.password
        ? message.replaceAll(credentials.password, "***")
        : message,
    )
  }
  await client.command({
    query: `SYSTEM RELOAD DICTIONARY ${q(database)}.identity_dict`,
  })
  return {
    database,
    uniqueEvents,
    retryRows,
    links,
    dictionaryLayout: "complex_key_hashed",
    stats: await tableStats(client, database),
  }
}

export async function stopMerges(
  client: ClickHouseClient,
  database: string,
  tables: readonly string[],
): Promise<void> {
  assertBenchDatabase(database)
  for (const t of tables) {
    await client.command({ query: `SYSTEM STOP MERGES ${q(database)}.${q(t)}` })
  }
}

// "Settled": merges on, then OPTIMIZE FINAL so duplicates are merged away.
export async function settle(
  client: ClickHouseClient,
  database: string,
  tables: readonly string[],
): Promise<void> {
  assertBenchDatabase(database)
  for (const t of tables) {
    await client.command({
      query: `SYSTEM START MERGES ${q(database)}.${q(t)}`,
    })
    await client.command({
      query: `OPTIMIZE TABLE ${q(database)}.${q(t)} FINAL`,
    })
  }
}

export async function readParams(
  client: ClickHouseClient,
  database: string,
): Promise<GeneratorParams> {
  assertBenchDatabase(database)
  const result = await client.query({
    query: `SELECT value FROM ${q(database)}.bench_meta WHERE key = 'params'`,
    format: "JSONEachRow",
  })
  const rows = await result.json<{ value: string }>()
  const value = rows[0]?.value
  if (!value) throw new Error(`No benchmark data found in ${database}`)
  return JSON.parse(value) as GeneratorParams
}
