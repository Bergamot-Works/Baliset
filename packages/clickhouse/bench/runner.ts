import type { ClickHouseClient } from "@clickhouse/client"

import {
  ALL_CANDIDATES,
  type Candidate,
  type CandidateName,
  DICTIONARY_LAYOUT,
  TRUTH_TABLE,
} from "./candidates"
import { benchTargets, type GeneratorParams, hash32, Rng } from "./generator"
import {
  assertBenchDatabase,
  assertSettled,
  dictionaryInfo,
  type DictionaryInfo,
  type LoadSummary,
  type MergeWait,
  readLoad,
  rowCount,
  settle,
  stopMerges,
  type TableStat,
  tableStats,
  waitForMerges,
} from "./loader"
import {
  attachQueryLog,
  captureEnvironment,
  COLD_CACHES,
  type EnvironmentInfo,
  measure,
  median,
  newRunId,
  type Sample,
} from "./protocol"
import {
  benchSpecs,
  buildSql,
  type JoinForm,
  joinFormsFor,
  normalize,
  type QueryResult,
  type QuerySpec,
  type ReadMode,
  sameResult,
  type TrendRow,
} from "./queries"

export type MergeState = "unmerged" | "settled"

export const NOTES = [
  '"unmerged" means never merged: every insert batch spans all monthly partitions and the whole key range, and merges stay stopped. It is a worst case for duplicates and part counts, not a model of real ingest.',
  "read_rows and read_bytes are not comparable across read modes: FINAL and LIMIT 1 BY read parts differently and FINAL can report more rows than the table holds.",
  "Before each merge state the harness ran OPTIMIZE FINAL on the tables that are not intentionally unmerged and waited until system.merges was empty for the benchmark database.",
]

export interface RunOptions {
  database: string
  candidates: readonly CandidateName[]
  modes: readonly ReadMode[]
  states: readonly MergeState[]
  warmRuns: number
  /** Per-query max_execution_time in seconds. */
  queryTimeoutSeconds?: number
  /** Per-query max_memory_usage in bytes. */
  queryMaxMemoryBytes?: number
  /** Replaces the query_log reader (tests). */
  attachLogs?: typeof attachQueryLog
  /** Mixed into the seed of the random execution order; recorded. */
  orderSeed?: string
  /** Called with the partial report after each candidate and state. */
  onProgress?: (report: BenchReport) => void | Promise<void>
  log?: (message: string) => void
}

export const DEFAULT_QUERY_TIMEOUT_SECONDS = 600
export const DEFAULT_QUERY_MAX_MEMORY_BYTES = 5_000_000_000

export interface Measurement {
  candidate: CandidateName
  state: MergeState
  mode: ReadMode
  query: string
  joinForm: JoinForm
  /** Position in the randomised execution order of its state. */
  order: number
  sql: string
  // "overcount" is only allowed for unmerged + none (a finding, not a failure).
  check: "ok" | "overcount" | "error"
  overcount?: {
    expected: QueryResult
    actual: QueryResult
    extraEvents: number | null
  }
  error?: string
  cold: Sample | null
  warm: Sample[]
  medianWarmQueryMs: number
  medianWarmWallMs: number
}

export interface CandidateDefinition {
  name: CandidateName
  orderBy: string
  partitionBy: string | null
}

export interface BenchReport {
  runId: string
  /** false while the run is in progress (incremental output). */
  complete: boolean
  /** null only when capturing it failed (see error). */
  environment: EnvironmentInfo | null
  /** Set when the run failed; complete stays false. */
  error?: string
  orderSeed: string
  params: GeneratorParams
  load: LoadSummary | null
  dictionary: DictionaryInfo
  candidates: CandidateDefinition[]
  notes: string[]
  coldCaches: readonly string[]
  queryTimeoutSeconds: number
  queryMaxMemoryBytes: number
  warmRuns: number
  /** Set when attaching query_log numbers failed. */
  timingsError?: string
  specs: QuerySpec[]
  tables: Record<string, TableStat[]>
  mergeWaits: Record<string, MergeWait>
  executionOrder: Record<string, string[]>
  skippedStates: string[]
  measurements: Measurement[]
}

async function run(
  client: ClickHouseClient,
  sql: string,
): Promise<Record<string, unknown>[]> {
  const result = await client.query({ query: sql, format: "JSONEachRow" })
  return result.json<Record<string, unknown>>()
}

const noKey: readonly string[] = []

// Expected answers: every query on events_truth (each unique event once). The
// three identity forms must agree with each other before one is used.
export async function computeExpected(
  client: ClickHouseClient,
  database: string,
  specs: QuerySpec[],
): Promise<Map<string, QueryResult>> {
  const expected = new Map<string, QueryResult>()
  for (const spec of specs) {
    for (const joinForm of joinFormsFor(spec)) {
      const sql = buildSql(spec, {
        database,
        table: TRUTH_TABLE,
        mode: "none",
        dedupeKey: noKey,
        joinForm,
      })
      const result = normalize(spec, await run(client, sql))
      const prior = expected.get(spec.id)
      if (prior && !sameResult(prior, result)) {
        throw new Error(
          `Identity join forms disagree on ${spec.id} (${joinForm}): ${JSON.stringify(prior)} vs ${JSON.stringify(result)}`,
        )
      }
      expected.set(spec.id, result)
    }
  }
  return expected
}

// Rows and active parts of every candidate must equal what the load recorded
// (merges are stopped, so nothing may have changed).
export function unmergedMismatches(
  atLoad: readonly TableStat[],
  now: readonly TableStat[],
  tables: readonly string[],
): string[] {
  const problems: string[] = []
  for (const t of tables) {
    const was = atLoad.find((s) => s.table === t)
    const is = now.find((s) => s.table === t)
    if (!was || !is) {
      problems.push(`${t}: missing`)
    } else if (was.rows !== is.rows || was.parts !== is.parts) {
      problems.push(
        `${t}: ${is.rows} rows in ${is.parts} parts, load recorded ${was.rows} rows in ${was.parts} parts`,
      )
    }
  }
  return problems
}

function describe(result: QueryResult): string {
  const text = JSON.stringify(result)
  return text.length > 400 ? `${text.slice(0, 400)}...` : text
}

function isTrend(result: QueryResult): result is TrendRow[] {
  return result.every(
    (r) => typeof r === "object" && "events" in r && "event_name" in r,
  )
}

// An unmerged table read without dedupe may only count more events than the
// truth: a trend result with the same groups, every count at least the
// expected one and at least one greater. Anything else (fewer rows, other
// groups, a different funnel or retention result) is a real mismatch.
export function classifyOvercount(
  actual: QueryResult,
  want: QueryResult,
): { extraEvents: number } | null {
  if (actual.length === 0 || actual.length !== want.length) return null
  if (!isTrend(actual) || !isTrend(want)) return null
  let extra = 0
  for (const [i, a] of actual.entries()) {
    const w = want[i]
    if (!w || a.event_name !== w.event_name || a.events < w.events) return null
    extra += a.events - w.events
  }
  return extra > 0 ? { extraEvents: extra } : null
}

// Seeded Fisher-Yates, so the order is reproducible and recorded.
export function seededShuffle<T>(items: T[], seed: number, salt: string): T[] {
  const out = [...items]
  const rng = new Rng(hash32(seed, "order", salt))
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(i + 1)
    const a = out[i]
    const b = out[j]
    if (a !== undefined && b !== undefined) {
      out[i] = b
      out[j] = a
    }
  }
  return out
}

interface Combo {
  candidate: Candidate
  mode: ReadMode
  spec: QuerySpec
  joinForm: JoinForm
}

export async function runBenchmark(
  client: ClickHouseClient,
  params: GeneratorParams,
  options: RunOptions,
): Promise<BenchReport> {
  const { database, warmRuns } = options
  const timeout = options.queryTimeoutSeconds ?? DEFAULT_QUERY_TIMEOUT_SECONDS
  const maxMemory =
    options.queryMaxMemoryBytes ?? DEFAULT_QUERY_MAX_MEMORY_BYTES
  const attachLogs = options.attachLogs ?? attachQueryLog
  const log = options.log ?? (() => undefined)
  assertBenchDatabase(database)
  const candidates: Candidate[] = ALL_CANDIDATES.filter((c) =>
    options.candidates.includes(c.name),
  )
  const specs = benchSpecs(benchTargets(params))
  const runId = newRunId()
  let counter = 0
  const next = () => `${runId}:${counter++}`

  const measurements: Measurement[] = []
  const orderSeed = options.orderSeed ?? ""
  const report: BenchReport = {
    runId,
    complete: false,
    environment: null,
    orderSeed,
    params,
    load: null,
    dictionary: {
      layout: DICTIONARY_LAYOUT,
      bytesAllocated: 0,
      elementCount: 0,
    },
    candidates: candidates.map((c) => ({
      name: c.name,
      orderBy: c.orderBy.join(", "),
      partitionBy: c.partitioned ? "toYYYYMM(timestamp)" : null,
    })),
    notes: NOTES,
    coldCaches: COLD_CACHES,
    queryTimeoutSeconds: timeout,
    queryMaxMemoryBytes: maxMemory,
    warmRuns,
    specs,
    tables: {},
    mergeWaits: {},
    executionOrder: {},
    skippedStates: [],
    measurements,
  }
  const sampleOf = (m: Measurement) => [...(m.cold ? [m.cold] : []), ...m.warm]
  const finishTimings = async () => {
    await attachLogs(client, runId, measurements.flatMap(sampleOf))
    for (const m of measurements) {
      m.medianWarmQueryMs = median(
        m.warm.map((x) => x.queryDurationMs ?? Number.NaN),
      )
    }
  }
  // Server-side numbers need SYSTEM FLUSH LOGS, which can trigger merges of
  // the system log tables, so logs are attached only at the end of a state
  // (and on failure); in-between writes carry wall-clock timings only.
  const progress = async (withLogs: boolean) => {
    if (withLogs) await finishTimings()
    await options.onProgress?.(report)
  }

  try {
    report.environment = await captureEnvironment(client)
    report.load = await readLoad(client, database)
    report.dictionary = await dictionaryInfo(client, database)
    const expected = await computeExpected(client, database, specs)
    const truthRows = await rowCount(client, database, TRUTH_TABLE)
    for (const state of (["unmerged", "settled"] as const).filter((st) =>
      options.states.includes(st),
    )) {
      if (state === "unmerged") {
        if (report.load && report.load.retryRows > 0) {
          const problems = unmergedMismatches(
            report.load.stats,
            await tableStats(client, database),
            candidates.map((c) => c.name),
          )
          if (problems.length) {
            throw new Error(
              `The unmerged state no longer matches the load (${problems.join("; ")}); ClickHouse may have restarted or merged parts; re-run generate-and-load`,
            )
          }
        }
        const duplicated = (await tableStats(client, database)).some(
          (t) =>
            candidates.some((c) => c.name === t.table) && t.rows > truthRows,
        )
        if (!duplicated) {
          report.skippedStates.push(
            "unmerged: no duplicate rows are present (no retries, or the tables were already settled)",
          )
          continue
        }
        await stopMerges(
          client,
          database,
          candidates.map((c) => c.name),
        )
      } else {
        await settle(
          client,
          database,
          candidates.map((c) => c.name),
          { expectedRows: truthRows },
        )
        assertSettled(
          await tableStats(client, database),
          [TRUTH_TABLE],
          truthRows,
        )
      }
      report.mergeWaits[state] = await waitForMerges(client, database)
      report.tables[state] = await tableStats(client, database)

      const combos: Combo[] = []
      for (const candidate of candidates) {
        for (const mode of options.modes) {
          for (const spec of specs) {
            for (const joinForm of joinFormsFor(spec)) {
              combos.push({ candidate, mode, spec, joinForm })
            }
          }
        }
      }
      const ordered = seededShuffle(
        combos,
        params.seed,
        `${orderSeed}:${state}`,
      )
      const label = (c: Combo) =>
        `${c.candidate.name}/${c.mode}/${c.spec.id}/${c.joinForm}`
      report.executionOrder[state] = ordered.map(label)

      let done = 0
      for (const [order, combo] of ordered.entries()) {
        const { candidate: c, mode, spec, joinForm } = combo
        const sql = buildSql(spec, {
          database,
          table: c.name,
          mode,
          dedupeKey: c.orderBy,
          joinForm,
        })
        const base = {
          candidate: c.name,
          state,
          mode,
          query: spec.id,
          joinForm,
          order,
          sql,
        }
        const m = await measure(client, sql, next, warmRuns, timeout, maxMemory)
        if (!m.ok) {
          measurements.push({
            ...base,
            check: "error",
            error: m.error,
            cold: null,
            warm: [],
            medianWarmQueryMs: Number.NaN,
            medianWarmWallMs: Number.NaN,
          })
          log(`${label(combo)}: ${m.error}`)
          continue
        }
        const actual = normalize(spec, m.rows)
        const want = expected.get(spec.id)
        if (!want) throw new Error(`No expected result for ${spec.id}`)
        let check: Measurement["check"] = "ok"
        let overcount: Measurement["overcount"]
        if (!sameResult(actual, want)) {
          const over =
            state === "unmerged" && mode === "none"
              ? classifyOvercount(actual, want)
              : null
          if (over) {
            check = "overcount"
            overcount = {
              expected: want,
              actual,
              extraEvents: over.extraEvents,
            }
          } else {
            throw new Error(
              `Ground-truth mismatch: candidate=${c.name} state=${state} mode=${mode} query=${spec.id} join=${joinForm}\n  expected: ${describe(want)}\n  actual:   ${describe(actual)}`,
            )
          }
        }
        measurements.push({
          ...base,
          check,
          ...(overcount ? { overcount } : {}),
          cold: m.cold,
          warm: m.warm,
          medianWarmQueryMs: Number.NaN,
          medianWarmWallMs: median(m.warm.map((x) => x.wallMs)),
        })
        if (++done % candidates.length === 0) await progress(false)
      }
      log(`${state}: done`)
      await progress(true)
    }
  } catch (error) {
    // Keep what was gathered so far; complete stays false.
    report.error = error instanceof Error ? error.message : String(error)
    try {
      await finishTimings()
    } catch (timingError) {
      report.timingsError = `server-side timings are missing: ${timingError instanceof Error ? timingError.message : String(timingError)}`
    }
    try {
      await options.onProgress?.(report)
    } catch {
      // The original error is the one that matters.
    }
    throw error
  }

  report.complete = true
  await progress(true)
  return report
}

// ---- output ---------------------------------------------------------------

export function outputPaths(
  outDir: string,
  report: Pick<BenchReport, "runId" | "params">,
): { json: string; markdown: string } {
  const base = `${outDir.replace(/\/+$/, "")}/${report.runId}-rows${report.params.rows}-seed${report.params.seed}`
  return { json: `${base}.json`, markdown: `${base}.md` }
}

function mb(bytes: number | null): string {
  return bytes === null ? "" : (bytes / 1024 / 1024).toFixed(1)
}

// The in-memory figure did not differ between primary keys in ClickHouse 25.8
// (see ADR-0008), so the on-disk size is shown next to it.
export function renderTableSizes(
  tables: Record<string, TableStat[]>,
): string[] {
  const kib = (n: number | undefined) =>
    n === undefined ? "n/a" : (n / 1024).toFixed(1)
  const lines = [
    "| state | table | rows | parts | partitions | max parts per partition | compressed MiB | uncompressed MiB | primary index in memory KiB | primary index on disk KiB | marks |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ]
  for (const [state, stats] of Object.entries(tables)) {
    for (const s of stats) {
      lines.push(
        `| ${state} | ${s.table} | ${s.rows} | ${s.parts} | ${s.partitions} | ${s.maxPartsPerPartition} | ${mb(s.compressedBytes)} | ${mb(s.uncompressedBytes)} | ${kib(s.primaryKeyBytes)} | ${kib(s.primaryKeyDiskBytes)} | ${s.marks ?? "n/a"} |`,
      )
    }
  }
  return lines
}

export function renderMarkdown(report: BenchReport): string {
  const env = report.environment
  if (!env) {
    return `# ClickHouse key benchmark ${report.runId}\n\n- Complete: false\n- Error: ${report.error ?? "unknown"}\n`
  }
  const srv = env.server
  const gib = (n: number | null) =>
    n === null ? "?" : (n / 2 ** 30).toFixed(1)
  const load = report.load
  const lines = [
    `# ClickHouse key benchmark ${report.runId}`,
    "",
    `- Complete: ${report.complete}`,
    `- Date: ${env.capturedAt}`,
    `- Harness commit: ${env.harnessCommit ?? "unknown"}${env.harnessDirty ? " (uncommitted changes in the working tree)" : ""}`,
    ...(report.error ? [`- Error: ${report.error}`] : []),
    ...(report.timingsError ? [`- ${report.timingsError}`] : []),
    `- Execution order seed: ${JSON.stringify(report.orderSeed)} (with the run seed)`,
    `- ClickHouse server: ${env.clickhouseVersion}, ${srv.logicalCores ?? "?"} logical cores, ${gib(srv.osMemoryTotalBytes)} GiB OS memory, max_threads ${srv.settings["max_threads"] ?? "?"}`,
    `- Client host (not the server): ${env.clientHost.cpuModel}, ${env.clientHost.cpuCores} cores, ${gib(env.clientHost.totalMemoryBytes)} GiB, ${env.clientHost.platform} ${env.clientHost.release} ${env.clientHost.arch}`,
    `- Parameters: ${JSON.stringify(report.params)}`,
    load
      ? `- Loaded: ${load.uniqueEvents} unique events, ${load.retryRows} retry rows, ${load.links} link rows, ${load.distinctUsers} distinct users generated (of ${report.params.users} requested), batch size ${load.batchSize}, insert concurrency ${load.insertConcurrency}, peak server memory per insert ${mb(Math.max(0, ...Object.values(load.peakInsertMemoryBytes)))} MiB`
      : "- Loaded: unknown",
    `- Identity dictionary: ${report.dictionary.layout}, ${report.dictionary.elementCount} elements, ${report.dictionary.bytesAllocated} bytes allocated`,
    `- Cold run: ${report.coldCaches.join("; ")} (OS page cache not dropped); warm: median of ${report.measurements.find((m) => m.cold)?.warm.length ?? 0} runs; ${report.warmRuns} warm runs configured; per-query max_execution_time ${report.queryTimeoutSeconds} s, max_memory_usage ${report.queryMaxMemoryBytes} bytes`,
    ...Object.entries(report.mergeWaits).map(
      ([state, w]) =>
        `- Merge wait before ${state}: ${w.waitedMs} ms, ${w.polls} polls`,
    ),
    ...report.skippedStates.map((s) => `- Skipped state: ${s}`),
    "",
    "## Notes",
    "",
    ...report.notes.map((n) => `- ${n}`),
    "",
    "## Candidates",
    "",
    "| table | ORDER BY | PARTITION BY |",
    "| --- | --- | --- |",
    ...report.candidates.map(
      (c) => `| ${c.name} | ${c.orderBy} | ${c.partitionBy ?? "none"} |`,
    ),
    "",
    "## Tables",
    "",
    ...renderTableSizes(report.tables),
  ]
  lines.push(
    "",
    "## Timings",
    "",
    "read rows is not comparable across read modes (FINAL can read more rows than the table holds).",
    "",
    "| candidate | state | mode | query | join | check | cold ms | warm median ms | read rows | read MiB | memory MiB |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  )
  for (const m of report.measurements) {
    const first = m.warm[0]
    const check =
      m.check === "error"
        ? `error: ${m.error ?? ""}`
        : m.check === "overcount" && m.overcount?.extraEvents != null
          ? `overcount (+${m.overcount.extraEvents} events)`
          : m.check
    lines.push(
      `| ${m.candidate} | ${m.state} | ${m.mode} | ${m.query} | ${m.joinForm} | ${check} | ${m.cold?.queryDurationMs ?? ""} | ${m.check === "error" ? "" : m.medianWarmQueryMs} | ${first?.readRows ?? ""} | ${mb(first?.readBytes ?? null)} | ${mb(first?.memoryUsage ?? null)} |`,
    )
  }
  lines.push("")
  return lines.join("\n")
}
