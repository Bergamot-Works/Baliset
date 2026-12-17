import type { ClickHouseClient } from "@clickhouse/client"

import {
  type Candidate,
  type CandidateName,
  CANDIDATES,
  DICTIONARY_LAYOUT,
  TRUTH_TABLE,
} from "./candidates"
import { benchTargets, type GeneratorParams } from "./generator"
import {
  assertBenchDatabase,
  rowCount,
  settle,
  stopMerges,
  type TableStat,
  tableStats,
} from "./loader"
import {
  attachQueryLog,
  captureEnvironment,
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
} from "./queries"

export type MergeState = "unmerged" | "settled"

export interface RunOptions {
  database: string
  candidates: readonly CandidateName[]
  modes: readonly ReadMode[]
  states: readonly MergeState[]
  warmRuns: number
  log?: (message: string) => void
}

export interface Measurement {
  candidate: CandidateName
  state: MergeState
  mode: ReadMode
  query: string
  joinForm: JoinForm
  // "overcount" is only allowed for unmerged + none (a finding, not a failure).
  check: "ok" | "overcount"
  cold: Sample
  warm: Sample[]
  medianWarmQueryMs: number
  medianWarmWallMs: number
}

export interface BenchReport {
  runId: string
  environment: EnvironmentInfo
  params: GeneratorParams
  dictionaryLayout: string
  specs: QuerySpec[]
  tables: Record<string, TableStat[]>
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

function describe(result: QueryResult): string {
  const text = JSON.stringify(result)
  return text.length > 400 ? `${text.slice(0, 400)}...` : text
}

export async function runBenchmark(
  client: ClickHouseClient,
  params: GeneratorParams,
  options: RunOptions,
): Promise<BenchReport> {
  const { database, warmRuns } = options
  const log = options.log ?? (() => undefined)
  assertBenchDatabase(database)
  const candidates: Candidate[] = CANDIDATES.filter((c) =>
    options.candidates.includes(c.name),
  )
  const specs = benchSpecs(benchTargets(params))
  const runId = newRunId()
  let counter = 0
  const next = () => `${runId}:${counter++}`

  const expected = await computeExpected(client, database, specs)
  const truthRows = await rowCount(client, database, TRUTH_TABLE)
  const measurements: Measurement[] = []
  const tables: Record<string, TableStat[]> = {}
  const skippedStates: string[] = []

  for (const state of (["unmerged", "settled"] as const).filter((s) =>
    options.states.includes(s),
  )) {
    if (state === "unmerged") {
      const duplicated = (await tableStats(client, database)).some(
        (s) => candidates.some((c) => c.name === s.table) && s.rows > truthRows,
      )
      if (!duplicated) {
        skippedStates.push(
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
      )
    }
    tables[state] = await tableStats(client, database)
    for (const c of candidates) {
      for (const mode of options.modes) {
        for (const spec of specs) {
          for (const joinForm of joinFormsFor(spec)) {
            const sql = buildSql(spec, {
              database,
              table: c.name,
              mode,
              dedupeKey: c.orderBy,
              joinForm,
            })
            const m = await measure(client, sql, next, warmRuns)
            const actual = normalize(spec, m.rows)
            const want = expected.get(spec.id)
            if (!want) throw new Error(`No expected result for ${spec.id}`)
            let check: Measurement["check"] = "ok"
            if (!sameResult(actual, want)) {
              if (state === "unmerged" && mode === "none") {
                check = "overcount"
              } else {
                throw new Error(
                  `Ground-truth mismatch: candidate=${c.name} state=${state} mode=${mode} query=${spec.id} join=${joinForm}\n  expected: ${describe(want)}\n  actual:   ${describe(actual)}`,
                )
              }
            }
            measurements.push({
              candidate: c.name,
              state,
              mode,
              query: spec.id,
              joinForm,
              check,
              cold: m.cold,
              warm: m.warm,
              medianWarmQueryMs: Number.NaN,
              medianWarmWallMs: median(m.warm.map((s) => s.wallMs)),
            })
          }
        }
      }
      log(`${state}: ${c.name} done`)
    }
  }

  await attachQueryLog(
    client,
    runId,
    measurements.flatMap((m) => [m.cold, ...m.warm]),
  )
  for (const m of measurements) {
    m.medianWarmQueryMs = median(
      m.warm.map((s) => s.queryDurationMs ?? Number.NaN),
    )
  }
  return {
    runId,
    environment: await captureEnvironment(client),
    params,
    dictionaryLayout: DICTIONARY_LAYOUT,
    specs,
    tables,
    skippedStates,
    measurements,
  }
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

export function renderMarkdown(report: BenchReport): string {
  const env = report.environment
  const lines = [
    `# ClickHouse key benchmark ${report.runId}`,
    "",
    `- Date: ${env.capturedAt}`,
    `- ClickHouse: ${env.clickhouseVersion}`,
    `- Machine: ${env.node.cpuModel}, ${env.node.cpuCores} cores, ${(env.node.totalMemoryBytes / 2 ** 30).toFixed(1)} GiB, ${env.node.platform} ${env.node.release} ${env.node.arch}`,
    `- Parameters: ${JSON.stringify(report.params)}`,
    `- Identity dictionary layout: ${report.dictionaryLayout}`,
    `- Cold run: mark and uncompressed caches dropped (OS page cache not dropped); warm: median of ${report.measurements[0]?.warm.length ?? 0} runs`,
    ...report.skippedStates.map((s) => `- Skipped state: ${s}`),
    "",
    "## Tables",
    "",
    "| state | table | rows | parts | compressed MiB | uncompressed MiB |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ]
  for (const [state, stats] of Object.entries(report.tables)) {
    for (const s of stats) {
      lines.push(
        `| ${state} | ${s.table} | ${s.rows} | ${s.parts} | ${mb(s.compressedBytes)} | ${mb(s.uncompressedBytes)} |`,
      )
    }
  }
  lines.push(
    "",
    "## Timings",
    "",
    "| candidate | state | mode | query | join | check | cold ms | warm median ms | read rows | read MiB | memory MiB |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  )
  for (const m of report.measurements) {
    const first = m.warm[0]
    lines.push(
      `| ${m.candidate} | ${m.state} | ${m.mode} | ${m.query} | ${m.joinForm} | ${m.check} | ${m.cold.queryDurationMs} | ${m.medianWarmQueryMs} | ${first?.readRows ?? ""} | ${mb(first?.readBytes ?? null)} | ${mb(first?.memoryUsage ?? null)} |`,
    )
  }
  lines.push("")
  return lines.join("\n")
}
