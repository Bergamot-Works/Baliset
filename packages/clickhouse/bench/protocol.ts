import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import os from "node:os"

import { type ClickHouseClient, ClickHouseError } from "@clickhouse/client"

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
  /** Git commit of the harness, null when git is not available. */
  harnessCommit: string | null
  /** True when the working tree has uncommitted changes (null: unknown). */
  harnessDirty: boolean | null
  clickhouseVersion: string
  buildOptions: Record<string, string>
  /** The ClickHouse server (what the timings describe). */
  server: {
    logicalCores: number | null
    physicalCores: number | null
    osMemoryTotalBytes: number | null
    cgroupMemoryTotalBytes: number | null
    settings: Record<string, string>
  }
  /** The machine running this script, which may differ from the server. */
  clientHost: {
    platform: string
    release: string
    arch: string
    cpuModel: string
    cpuCores: number
    totalMemoryBytes: number
  }
}

// What a cold run drops. The OS page cache is not dropped.
export const COLD_CACHES = [
  "SYSTEM DROP MARK CACHE",
  "SYSTEM DROP UNCOMPRESSED CACHE",
  "SYSTEM DROP QUERY CONDITION CACHE",
] as const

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

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return null
  }
}

function harnessCommit(): string | null {
  return git(["rev-parse", "HEAD"])?.trim() ?? null
}

function harnessDirty(): boolean | null {
  const status = git(["status", "--porcelain", "--", ".."])
  return status === null ? null : status.trim() !== ""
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
  const settings = await one<{ name: string; value: string }>(
    `SELECT name, value FROM system.settings WHERE name IN ('max_threads', 'max_memory_usage', 'max_execution_time', 'use_query_condition_cache', 'join_algorithm', 'join_use_nulls', 'final', 'max_block_size')`,
  )
  // Docker-style servers do not report NumberOfLogicalCPUCores; count the
  // per-CPU metrics instead.
  const perCpu = await one<{ n: string }>(
    `SELECT count() AS n FROM system.asynchronous_metrics WHERE match(metric, '^OSUserTimeCPU[0-9]+$')`,
  )
  const metric = (name: string): number | null => {
    const m = metrics.find((x) => x.metric === name)
    return m ? Number(m.value) : null
  }
  const cpus = os.cpus()
  return {
    capturedAt: new Date().toISOString(),
    harnessCommit: harnessCommit(),
    harnessDirty: harnessDirty(),
    clickhouseVersion: version[0]?.v ?? "unknown",
    buildOptions: Object.fromEntries(build.map((b) => [b.name, b.value])),
    server: {
      logicalCores:
        metric("NumberOfLogicalCPUCores") ?? (Number(perCpu[0]?.n) || null),
      physicalCores: metric("NumberOfPhysicalCPUCores"),
      osMemoryTotalBytes: metric("OSMemoryTotal"),
      cgroupMemoryTotalBytes: metric("CGroupMemoryTotal"),
      settings: Object.fromEntries(settings.map((x) => [x.name, x.value])),
    },
    clientHost: {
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
  for (const query of COLD_CACHES) await client.command({ query })
}

export interface Timed {
  rows: Record<string, unknown>[]
  sample: Sample
}

export async function timedQuery(
  client: ClickHouseClient,
  sql: string,
  comment: string,
  timeoutSeconds: number,
  maxMemoryBytes: number,
): Promise<Timed> {
  const started = performance.now()
  const result = await client.query({
    query: sql,
    format: "JSONEachRow",
    clickhouse_settings: {
      log_comment: comment,
      max_execution_time: timeoutSeconds,
      max_memory_usage: String(maxMemoryBytes),
    },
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

// TIMEOUT_EXCEEDED (159) and MEMORY_LIMIT_EXCEEDED (241) are recorded as
// results; every other error still aborts the run.
const TOLERATED_CODES = new Set(["159", "241"])

export function toleratedError(error: unknown): string | null {
  if (error instanceof ClickHouseError && TOLERATED_CODES.has(error.code)) {
    return `${error.type}: ${error.message.split("\n")[0] ?? ""}`
  }
  return null
}

export type Measured =
  | {
      ok: true
      rows: Record<string, unknown>[]
      cold: Sample
      warm: Sample[]
    }
  | { ok: false; error: string }

// One cold run (mark, uncompressed and query condition caches dropped; the OS
// page cache is not dropped) followed by `warmRuns` warm runs. `next` hands
// out unique log_comments for the run. A timed-out or memory-exceeded query
// returns an error instead of throwing.
//
// Note: read_rows is not comparable across read modes. FINAL and LIMIT 1 BY
// read parts differently, and FINAL can report more rows than the table holds.
export async function measure(
  client: ClickHouseClient,
  sql: string,
  next: () => string,
  warmRuns: number,
  timeoutSeconds: number,
  maxMemoryBytes: number,
): Promise<Measured> {
  try {
    await dropCaches(client)
    const cold = await timedQuery(
      client,
      sql,
      next(),
      timeoutSeconds,
      maxMemoryBytes,
    )
    const warm: Sample[] = []
    for (let i = 0; i < warmRuns; i++) {
      warm.push(
        (await timedQuery(client, sql, next(), timeoutSeconds, maxMemoryBytes))
          .sample,
      )
    }
    return { ok: true, rows: cold.rows, cold: cold.sample, warm }
  } catch (error) {
    const tolerated = toleratedError(error)
    if (tolerated === null) throw error
    return { ok: false, error: tolerated }
  }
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
