import { randomUUID } from "node:crypto"
import os from "node:os"

import type { ClickHouseClient } from "@clickhouse/client"

export interface Sample {
  comment: string
  wallMs: number
  queryDurationMs: number | null
  readRows: number | null
  readBytes: number | null
  memoryUsage: number | null
}

export interface EnvironmentInfo {
  capturedAt: string
  clickhouseVersion: string
  buildOptions: Record<string, string>
  serverMetrics: Record<string, number>
  node: {
    platform: string
    release: string
    arch: string
    cpuModel: string
    cpuCores: number
    totalMemoryBytes: number
  }
}

export function newRunId(): string {
  return `bench${randomUUID().replaceAll("-", "").slice(0, 12)}`
}

export function median(values: number[]): number {
  if (!values.length) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2
    ? (sorted[mid] ?? Number.NaN)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

export async function captureEnvironment(
  client: ClickHouseClient,
): Promise<EnvironmentInfo> {
  const one = async <T>(query: string): Promise<T[]> =>
    (await client.query({ query, format: "JSONEachRow" })).json<T>()
  const version = await one<{ v: string }>("SELECT version() AS v")
  const build = await one<{ name: string; value: string }>(
    `SELECT name, value FROM system.build_options WHERE name IN ('VERSION_FULL', 'BUILD_TYPE', 'COMPILER', 'SYSTEM', 'USE_JEMALLOC', 'CXX_FLAGS')`,
  )
  const metrics = await one<{ metric: string; value: number }>(
    `SELECT metric, value FROM system.asynchronous_metrics WHERE metric IN ('OSMemoryTotal', 'CGroupMemoryTotal', 'NumberOfPhysicalCPUCores', 'NumberOfLogicalCPUCores')`,
  )
  const cpus = os.cpus()
  return {
    capturedAt: new Date().toISOString(),
    clickhouseVersion: version[0]?.v ?? "unknown",
    buildOptions: Object.fromEntries(build.map((b) => [b.name, b.value])),
    serverMetrics: Object.fromEntries(
      metrics.map((m) => [m.metric, Number(m.value)]),
    ),
    node: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuModel: cpus[0]?.model ?? "unknown",
      cpuCores: cpus.length,
      totalMemoryBytes: os.totalmem(),
    },
  }
}

export async function dropCaches(client: ClickHouseClient): Promise<void> {
  await client.command({ query: "SYSTEM DROP MARK CACHE" })
  await client.command({ query: "SYSTEM DROP UNCOMPRESSED CACHE" })
}

export interface Timed {
  rows: Record<string, unknown>[]
  sample: Sample
}

export async function timedQuery(
  client: ClickHouseClient,
  sql: string,
  comment: string,
): Promise<Timed> {
  const started = performance.now()
  const result = await client.query({
    query: sql,
    format: "JSONEachRow",
    clickhouse_settings: { log_comment: comment },
  })
  const rows = await result.json<Record<string, unknown>>()
  return {
    rows,
    sample: {
      comment,
      wallMs: performance.now() - started,
      queryDurationMs: null,
      readRows: null,
      readBytes: null,
      memoryUsage: null,
    },
  }
}

// One cold run (mark and uncompressed caches dropped; the OS page cache is not
// dropped) followed by `warmRuns` warm runs. `next` hands out unique
// log_comments for the run.
export async function measure(
  client: ClickHouseClient,
  sql: string,
  next: () => string,
  warmRuns: number,
): Promise<{ rows: Record<string, unknown>[]; cold: Sample; warm: Sample[] }> {
  await dropCaches(client)
  const cold = await timedQuery(client, sql, next())
  const warm: Sample[] = []
  for (let i = 0; i < warmRuns; i++) {
    warm.push((await timedQuery(client, sql, next())).sample)
  }
  return { rows: cold.rows, cold: cold.sample, warm }
}

// Fills the server-side numbers from system.query_log (flushed first).
export async function attachQueryLog(
  client: ClickHouseClient,
  runId: string,
  samples: Sample[],
): Promise<void> {
  await client.command({ query: "SYSTEM FLUSH LOGS" })
  const result = await client.query({
    query: `SELECT log_comment, query_duration_ms, read_rows, read_bytes, memory_usage
      FROM system.query_log
      WHERE type = 'QueryFinish' AND startsWith(log_comment, {prefix:String})`,
    query_params: { prefix: `${runId}:` },
    format: "JSONEachRow",
  })
  const rows = await result.json<{
    log_comment: string
    query_duration_ms: string | number
    read_rows: string | number
    read_bytes: string | number
    memory_usage: string | number
  }>()
  const byComment = new Map(rows.map((r) => [r.log_comment, r]))
  for (const s of samples) {
    const r = byComment.get(s.comment)
    if (!r) {
      throw new Error(`query_log has no entry for ${s.comment}`)
    }
    s.queryDurationMs = Number(r.query_duration_ms)
    s.readRows = Number(r.read_rows)
    s.readBytes = Number(r.read_bytes)
    s.memoryUsage = Number(r.memory_usage)
  }
}
