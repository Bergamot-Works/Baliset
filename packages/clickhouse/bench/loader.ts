import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"

import {
  type ClickHouseClient,
  ClickHouseError,
  createClient,
} from "@clickhouse/client"

import {
  ALL_CANDIDATES,
  type Candidate,
  candidateByName,
  candidateDdl,
  type CandidateName,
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

// request_timeout is a socket idle timeout: the client gives up when no bytes
// have moved for that long. HTTP progress headers are only sent while a query
// streams results, not during OPTIMIZE, so a long OPTIMIZE FINAL is covered
// only by this limit on a direct connection (a proxy with a shorter idle
// timeout would still cut it). Queries are bounded by max_execution_time.
export const CLIENT_IDLE_TIMEOUT_MS = 4 * 3_600_000

export function createBenchClient(url: string): ClickHouseClient {
  return createClient({ url, request_timeout: CLIENT_IDLE_TIMEOUT_MS })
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
  partitions: number
  maxPartsPerPartition: number
  /**
   * Primary index memory (primary_key_bytes_in_memory), active parts. Absent
   * in older result files. Some ClickHouse versions report the same value for
   * different primary keys, so compare primaryKeyDiskBytes as well.
   */
  primaryKeyBytes?: number
  /** Primary index size on disk (primary_key_size), active parts. Absent in older result files. */
  primaryKeyDiskBytes?: number
  /** Marks, active parts. Absent in older result files. */
  marks?: number
}

export async function tableStats(
  client: ClickHouseClient,
  database: string,
): Promise<TableStat[]> {
  assertBenchDatabase(database)
  const result = await client.query({
    query: `SELECT table, sum(p_rows) AS rows, sum(p_parts) AS parts, sum(p_compressed) AS compressed,
        sum(p_uncompressed) AS uncompressed, count() AS partitions, max(p_parts) AS max_parts,
        sum(p_pk_bytes) AS pk_bytes, sum(p_pk_disk) AS pk_disk_bytes, sum(p_marks) AS marks
      FROM (
        SELECT table, partition, sum(rows) AS p_rows, count() AS p_parts,
          sum(data_compressed_bytes) AS p_compressed, sum(data_uncompressed_bytes) AS p_uncompressed,
          sum(primary_key_bytes_in_memory) AS p_pk_bytes, sum(primary_key_size) AS p_pk_disk,
          sum(marks) AS p_marks
        FROM system.parts
        WHERE database = {database:String} AND active
        GROUP BY table, partition
      )
      GROUP BY table ORDER BY table`,
    query_params: { database },
    format: "JSONEachRow",
  })
  return parseTableStatRows(
    await result.json<{
      table: string
      rows: string
      parts: string
      compressed: string
      uncompressed: string
      partitions: string
      max_parts: string
      pk_bytes?: string
      pk_disk_bytes?: string
      marks?: string
    }>(),
  )
}

export function parseTableStatRows(
  rows: readonly {
    table: string
    rows: string
    parts: string
    compressed: string
    uncompressed: string
    partitions: string
    max_parts: string
    pk_bytes?: string
    pk_disk_bytes?: string
    marks?: string
  }[],
): TableStat[] {
  return rows.map((r) => ({
    table: r.table,
    rows: Number(r.rows),
    parts: Number(r.parts),
    compressedBytes: Number(r.compressed),
    uncompressedBytes: Number(r.uncompressed),
    partitions: Number(r.partitions),
    maxPartsPerPartition: Number(r.max_parts),
    ...(r.pk_bytes === undefined
      ? {}
      : { primaryKeyBytes: Number(r.pk_bytes) }),
    ...(r.pk_disk_bytes === undefined
      ? {}
      : { primaryKeyDiskBytes: Number(r.pk_disk_bytes) }),
    ...(r.marks === undefined ? {} : { marks: Number(r.marks) }),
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

// Removes the password from a message, in both the raw and the SQL-escaped
// form (quotes and backslashes), since the server may echo the statement.
export function scrubPassword(message: string, password: string): string {
  if (!password) return message
  const escaped = password.replaceAll("\\", "\\\\").replaceAll("'", "\\'")
  return message.replaceAll(escaped, "***").replaceAll(password, "***")
}

export interface LoadSummary {
  database: string
  uniqueEvents: number
  retryRows: number
  links: number
  distinctUsers: number
  batchSize: number
  insertConcurrency: number
  /** Largest server memory_usage of one insert, per table. */
  peakInsertMemoryBytes: Record<string, number>
  dictionaryLayout: string
  stats: TableStat[]
}

export interface DictionaryInfo {
  layout: string
  bytesAllocated: number
  elementCount: number
}

// Insert batches span all monthly partitions, so each batch adds one part per
// partition per table. With merges stopped, too many parts would make the
// server throttle (parts_to_delay_insert) or reject inserts and the
// measurements would no longer describe the intended data.
export const MAX_PARTS_PER_PARTITION = 800

export async function assertPartsWithinLimit(
  client: ClickHouseClient,
  database: string,
  limit: number = MAX_PARTS_PER_PARTITION,
): Promise<void> {
  const names = new Set<string>(ALL_CANDIDATES.map((c) => c.name))
  for (const s of await tableStats(client, database)) {
    if (names.has(s.table) && s.maxPartsPerPartition > limit) {
      throw new Error(
        `${s.table} has ${s.maxPartsPerPartition} active parts in one partition (limit ${limit}) while merges are stopped; raise --batch-size so inserts are not throttled`,
      )
    }
  }
}

export interface MergeWait {
  waitedMs: number
  polls: number
}

// Polls system.merges until nothing is merging in the database, so a
// measurement never overlaps a background merge.
export async function waitForMerges(
  client: ClickHouseClient,
  database: string,
  timeoutMs = 1_800_000,
  pollMs = 250,
  // The system log tables merge too (after SYSTEM FLUSH LOGS), so wait for them.
  databases: readonly string[] = [database, "system"],
): Promise<MergeWait> {
  assertBenchDatabase(database)
  const started = Date.now()
  let polls = 0
  for (;;) {
    polls++
    const result = await client.query({
      query: `SELECT table FROM system.merges WHERE has({databases:Array(String)}, database)`,
      query_params: { databases },
      format: "JSONEachRow",
    })
    const running = await result.json<{ table: string }>()
    if (!running.length) return { waitedMs: Date.now() - started, polls }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `Merges still running in ${database} after ${Math.round(timeoutMs / 1000)} s: ${[...new Set(running.map((r) => r.table))].join(", ")}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

export async function dictionaryInfo(
  client: ClickHouseClient,
  database: string,
): Promise<DictionaryInfo> {
  assertBenchDatabase(database)
  const result = await client.query({
    query: `SELECT bytes_allocated, element_count FROM system.dictionaries
      WHERE database = {database:String} AND name = 'identity_dict'`,
    query_params: { database },
    format: "JSONEachRow",
  })
  const row = (
    await result.json<{ bytes_allocated: string; element_count: string }>()
  )[0]
  return {
    layout: "complex_key_hashed",
    bytesAllocated: Number(row?.bytes_allocated ?? 0),
    elementCount: Number(row?.element_count ?? 0),
  }
}

// Rows go to the client as an object-mode stream, so it encodes them one at a
// time. An array would be turned into one string per insert (hundreds of MB at
// a million rows) and, with several inserts at once, exhaust the Node heap.
export async function insertRows(
  client: ClickHouseClient,
  database: string,
  table: string,
  rows: unknown[],
  comment?: string,
): Promise<void> {
  try {
    await client.insert({
      table: `${q(database)}.${q(table)}`,
      values: Readable.from(rows, { objectMode: true }),
      format: "JSONEachRow",
      ...(comment ? { clickhouse_settings: { log_comment: comment } } : {}),
    })
  } catch (error) {
    if (error instanceof ClickHouseError && error.code === "241") {
      throw new Error(
        `The server ran out of memory inserting ${rows.length} rows into ${table}; lower --batch-size (or keep --insert-concurrency at 1)`,
        { cause: error },
      )
    }
    throw error
  }
}

async function runLimited(
  tasks: (() => Promise<void>)[],
  limit: number,
): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++]
      if (task) await task()
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker),
  )
}

// Largest memory_usage of any load insert, per table, from system.query_log.
async function insertMemory(
  client: ClickHouseClient,
  loadId: string,
): Promise<Record<string, number>> {
  await client.command({ query: "SYSTEM FLUSH LOGS" })
  const result = await client.query({
    query: `SELECT log_comment, max(memory_usage) AS peak FROM system.query_log
      WHERE type = 'QueryFinish' AND startsWith(log_comment, {prefix:String})
      GROUP BY log_comment`,
    query_params: { prefix: `${loadId}:` },
    format: "JSONEachRow",
  })
  const out: Record<string, number> = {}
  for (const r of await result.json<{ log_comment: string; peak: string }>()) {
    out[r.log_comment.slice(loadId.length + 1)] = Number(r.peak)
  }
  return out
}

export async function loadBench(
  client: ClickHouseClient,
  params: GeneratorParams,
  database: string,
  log: (message: string) => void = () => undefined,
  credentials?: DictionaryCredentials,
  insertConcurrency = 1,
  candidateNames?: readonly CandidateName[],
): Promise<LoadSummary> {
  assertBenchDatabase(database)
  // Default: the default candidates; opt-in ones only when named.
  const candidates: readonly Candidate[] = candidateNames
    ? candidateNames.map((n) => candidateByName(n))
    : CANDIDATES
  await client.command({ query: `DROP DATABASE IF EXISTS ${q(database)}` })
  await client.command({ query: `CREATE DATABASE ${q(database)}` })
  for (const c of candidates) {
    await client.command({ query: candidateDdl(database, c) })
  }
  // Merges stay off while loading so duplicates survive for the "unmerged"
  // measurements; settle() turns them back on.
  for (const ddl of [
    truthDdl(database),
    identityLinksDdl(database),
    identityOverridesDdl(database),
    identityMappingViewDdl(database),
    metaDdl(database),
  ]) {
    await client.command({ query: ddl })
  }
  // The truth table is settled after loading, but its merges stay off too, so
  // load-time server memory is not shared with background merges.
  await stopMerges(client, database, [
    ...candidates.map((c) => c.name),
    TRUTH_TABLE,
  ])
  await insertRows(client, database, "bench_meta", [
    { key: "params", value: JSON.stringify(params) },
  ])
  const loadId = `load${randomUUID().replaceAll("-", "").slice(0, 12)}`

  let uniqueEvents = 0
  let retryRows = 0
  let links = 0
  const stats = { distinctUsers: 0 }
  for (const batch of generateBatches(params, stats)) {
    if (batch.kind === "events") {
      // Same rows into every candidate and the truth table, one insert each.
      await runLimited(
        [...candidates.map((c) => c.name), TRUTH_TABLE].map(
          (t) => () =>
            insertRows(client, database, t, batch.rows, `${loadId}:${t}`),
        ),
        insertConcurrency,
      )
      uniqueEvents += batch.rows.length
      await assertPartsWithinLimit(client, database)
      log(`loaded ${uniqueEvents} unique events`)
    } else if (batch.kind === "retries") {
      // Separate inserts, so retries land in their own parts.
      await runLimited(
        candidates.map(
          (c) => () =>
            insertRows(
              client,
              database,
              c.name,
              batch.rows,
              `${loadId}:${c.name}`,
            ),
        ),
        insertConcurrency,
      )
      retryRows += batch.rows.length
      await assertPartsWithinLimit(client, database)
    } else {
      await insertRows(client, database, "identity_links_bench", batch.rows)
      links += batch.rows.length
    }
  }
  await settle(client, database, [TRUTH_TABLE], { expectedRows: uniqueEvents })
  await settle(client, database, ["identity_links_bench"])
  try {
    await client.command({
      query: identityDictionaryDdl(database, credentials),
    })
  } catch (error) {
    // The server may echo the statement, which contains the password.
    const message = error instanceof Error ? error.message : String(error)
    // eslint-disable-next-line preserve-caught-error -- the cause echoes the password
    throw new Error(scrubPassword(message, credentials?.password ?? ""))
  }
  await client.command({
    query: `SYSTEM RELOAD DICTIONARY ${q(database)}.identity_dict`,
  })
  const summary: LoadSummary = {
    database,
    uniqueEvents,
    retryRows,
    links,
    distinctUsers: stats.distinctUsers,
    batchSize: params.batchSize,
    insertConcurrency,
    peakInsertMemoryBytes: await insertMemory(client, loadId),
    dictionaryLayout: "complex_key_hashed",
    stats: await tableStats(client, database),
  }
  await insertRows(client, database, "bench_meta", [
    { key: "load", value: JSON.stringify(summary) },
  ])
  return summary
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

export interface SettleCheck {
  /** Every table must hold exactly this many rows. */
  expectedRows?: number
}

// Pure check over table statistics: one active part per partition, and (when
// given) exactly the expected number of rows.
export function settledProblems(
  stats: readonly TableStat[],
  tables: readonly string[],
  expectedRows?: number,
): string[] {
  const problems: string[] = []
  for (const t of tables) {
    const s = stats.find((x) => x.table === t)
    if (!s) {
      problems.push(`${t}: no active parts`)
      continue
    }
    if (s.maxPartsPerPartition !== 1) {
      problems.push(
        `${t}: ${s.maxPartsPerPartition} active parts in a partition (${s.parts} parts, ${s.partitions} partitions), expected 1`,
      )
    }
    if (expectedRows !== undefined && s.rows !== expectedRows) {
      problems.push(`${t}: ${s.rows} rows, expected ${expectedRows}`)
    }
  }
  return problems
}

export function assertSettled(
  stats: readonly TableStat[],
  tables: readonly string[],
  expectedRows?: number,
): void {
  const problems = settledProblems(stats, tables, expectedRows)
  if (problems.length) {
    throw new Error(`Tables are not settled: ${problems.join("; ")}`)
  }
}

const OPTIMIZE_ATTEMPTS = 6
// CANNOT_ASSIGN_OPTIMIZE: nothing to merge, or a background merge held the
// lock until the wait timed out. Without optimize_throw_if_noop the server
// reports success in that case, which could leave a table unmerged.
const CANNOT_ASSIGN_OPTIMIZE = "388"
const MEMORY_LIMIT_EXCEEDED = "241"

// Memory errors and dropped sockets are retried once, after waiting for merges.
export function isTransientOptimizeError(error: unknown): boolean {
  if (error instanceof ClickHouseError) {
    return error.code === MEMORY_LIMIT_EXCEEDED
  }
  return (
    error instanceof Error &&
    /socket|ECONNRESET|hang up|ETIMEDOUT/i.test(error.message)
  )
}

// "Settled": merges on, then OPTIMIZE FINAL so duplicates are merged away.
// One table at a time, waiting for merges between tables; retries when
// OPTIMIZE could not run, and verifies the result.
export async function settle(
  client: ClickHouseClient,
  database: string,
  tables: readonly string[],
  check: SettleCheck = {},
): Promise<void> {
  assertBenchDatabase(database)
  for (const t of tables) {
    await client.command({
      query: `SYSTEM START MERGES ${q(database)}.${q(t)}`,
    })
    let transientRetried = false
    for (let attempt = 1; ; attempt++) {
      try {
        await client.command({
          query: `OPTIMIZE TABLE ${q(database)}.${q(t)} FINAL`,
          clickhouse_settings: {
            optimize_throw_if_noop: 1,
            optimize_skip_merged_partitions: 1,
          },
        })
        break
      } catch (error) {
        const noop =
          error instanceof ClickHouseError &&
          error.code === CANNOT_ASSIGN_OPTIMIZE
        if (!noop && !isTransientOptimizeError(error)) throw error
        if (!noop) {
          if (transientRetried) {
            throw new Error(
              `OPTIMIZE TABLE ${t} FINAL failed twice (memory or connection error); free server memory or lower --batch-size and re-run generate-and-load: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
          }
          transientRetried = true
        }
        await waitForMerges(client, database)
        // Already a single part per partition: nothing left to do.
        const stats = await tableStats(client, database)
        if (!settledProblems(stats, [t]).length) break
        if (attempt >= OPTIMIZE_ATTEMPTS) {
          throw new Error(
            `OPTIMIZE TABLE ${t} FINAL could not run after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
      }
    }
    await waitForMerges(client, database)
  }
  assertSettled(await tableStats(client, database), tables, check.expectedRows)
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

export async function readLoad(
  client: ClickHouseClient,
  database: string,
): Promise<LoadSummary | null> {
  assertBenchDatabase(database)
  const result = await client.query({
    query: `SELECT value FROM ${q(database)}.bench_meta WHERE key = 'load'`,
    format: "JSONEachRow",
  })
  const value = (await result.json<{ value: string }>())[0]?.value
  return value ? (JSON.parse(value) as LoadSummary) : null
}
