import { randomUUID } from "node:crypto"

import type { ClickHouseClient } from "@clickhouse/client"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { CANDIDATE_NAMES, TRUTH_TABLE } from "./candidates"
import { benchTargets, type GeneratorParams, resolveParams } from "./generator"
import {
  assertPartsWithinLimit,
  assertSettled,
  cleanBenchDatabases,
  createBenchClient,
  dictionaryCredentials,
  dropBenchDatabase,
  loadBench,
  type LoadSummary,
  readParams,
  settledProblems,
  tableStats,
  waitForMerges,
} from "./loader"
import { collectOracleData, oracleResult } from "./oracle"
import { measure, newRunId } from "./protocol"
import { benchSpecs, normalize, sameResult } from "./queries"
import {
  type BenchReport,
  computeExpected,
  renderMarkdown,
  runBenchmark,
} from "./runner"

const adminUrl = process.env["CLICKHOUSE_URL"]

const params: GeneratorParams = resolveParams({
  rows: 4000,
  users: 400,
  seed: 7,
  days: 30,
  projects: 3,
  retryShare: 0.1,
  linkDensity: 0.5,
  batchSize: 1500,
})
const specs = benchSpecs(benchTargets(params))

describe.skipIf(!adminUrl)("benchmark harness against ClickHouse", () => {
  const database = `baliset_bench_test_${randomUUID().replaceAll("-", "")}`
  let client: ClickHouseClient
  let summary: LoadSummary
  let report: BenchReport
  let progress: { complete: boolean; measurements: number }[] = []
  const options = {
    database,
    candidates: CANDIDATE_NAMES,
    modes: ["none", "final", "limit1by"] as const,
    states: ["unmerged", "settled"] as const,
    warmRuns: 1,
  }

  beforeAll(async () => {
    const url = adminUrl ?? ""
    client = createBenchClient(url)
    summary = await loadBench(
      client,
      params,
      database,
      undefined,
      dictionaryCredentials(url),
    )
  }, 120_000)
  afterAll(async () => {
    try {
      await dropBenchDatabase(client, database)
    } finally {
      await client.close()
    }
  })

  it("loads the same rows into every candidate, retries as extra rows", () => {
    expect(summary.uniqueEvents).toBe(params.rows)
    expect(summary.retryRows).toBeGreaterThan(0)
    const byTable = new Map(summary.stats.map((s) => [s.table, s]))
    expect(byTable.get(TRUTH_TABLE)?.rows).toBe(params.rows)
    for (const name of CANDIDATE_NAMES) {
      const stat = byTable.get(name)
      expect(stat?.rows).toBe(params.rows + summary.retryRows)
      expect(stat?.parts).toBeGreaterThan(0)
      expect(stat?.compressedBytes).toBeGreaterThan(0)
      expect(stat?.uncompressedBytes).toBeGreaterThan(0)
    }
    expect(byTable.get("identity_links_bench")?.rows).toBe(summary.links)
  })

  it("stores the generator parameters for later runs", async () => {
    expect(await readParams(client, database)).toEqual(params)
  })

  it("ground truth from events_truth equals the TypeScript oracle", async () => {
    const expected = await computeExpected(client, database, specs)
    const data = collectOracleData(params)
    for (const spec of specs) {
      const want = expected.get(spec.id)
      const got = oracleResult(data, spec)
      expect(want, spec.id).toBeDefined()
      expect(sameResult(got, want ?? []), spec.id).toBe(true)
    }
    // The workload must not be vacuous.
    const funnel = expected.get("funnel3_env_identity")
    expect(Array.isArray(funnel) ? funnel[0] : 0).toBeGreaterThan(0)
    expect(expected.get("retention7_env")).not.toEqual([])
    // Identity resolution matters: it joins anonymous and known activity.
    expect(expected.get("funnel3_env_identity")).not.toEqual(
      expected.get("funnel3_env"),
    )
  })

  it("every candidate, mode and query equals the ground truth, in both merge states", async () => {
    progress = []
    report = await runBenchmark(client, params, {
      ...options,
      onProgress: (r) => {
        progress.push({
          complete: r.complete,
          measurements: r.measurements.length,
        })
      },
    })
    const expectedCount =
      CANDIDATE_NAMES.length * 3 * 2 * (specs.length - 2 + 2 * 3)
    expect(report.measurements).toHaveLength(expectedCount)
    expect(report.skippedStates).toEqual([])
    for (const m of report.measurements) {
      if (m.check === "overcount") {
        expect([m.state, m.mode]).toEqual(["unmerged", "none"])
      }
    }
  }, 300_000)

  it("shows unmerged none over-counting, while FINAL and LIMIT 1 BY stay exact", () => {
    const over = report.measurements.filter((m) => m.check === "overcount")
    expect(over.some((m) => m.query === "trend_env")).toBe(true)
    // K2 has no environment in its key; the all-environments count is checked too.
    expect(
      over.some(
        (m) => m.query === "trend_allenv" && m.candidate === "events_k2",
      ),
    ).toBe(true)
    // The size of the over-count is recorded, not only a flag.
    for (const m of over.filter((x) => x.query.startsWith("trend"))) {
      expect(m.overcount?.extraEvents).toBeGreaterThan(0)
      expect(m.overcount?.expected).not.toEqual(m.overcount?.actual)
    }
    expect(
      report.measurements.filter(
        (m) => m.state === "unmerged" && m.mode !== "none" && m.check !== "ok",
      ),
    ).toEqual([])
    expect(
      report.measurements.filter(
        (m) => m.state === "settled" && m.check !== "ok",
      ),
    ).toEqual([])
  })

  it("agrees across the three identity forms", () => {
    for (const q of ["funnel3_env_identity", "funnel5_env_identity"]) {
      const forms = report.measurements.filter(
        (m) =>
          m.query === q && m.state === "settled" && m.candidate === "events_k1",
      )
      expect(new Set(forms.map((m) => m.joinForm))).toEqual(
        new Set(["join", "any_join", "dict"]),
      )
      expect(forms.every((m) => m.check === "ok")).toBe(true)
    }
  })

  it("records the protocol fields", () => {
    const m = report.measurements.find((x) => x.cold)
    expect(m?.cold?.queryDurationMs).not.toBeNull()
    expect(m?.cold?.readRows).not.toBeNull()
    expect(m?.cold?.readBytes).not.toBeNull()
    expect(m?.cold?.memoryUsage).not.toBeNull()
    expect(m?.warm).toHaveLength(1)
    expect(Number.isNaN(m?.medianWarmQueryMs)).toBe(false)
    expect(m?.sql).toContain("SELECT")
    const env = report.environment
    if (!env) throw new Error("no environment")
    expect(env.clickhouseVersion).toMatch(/^\d+\./)
    expect(env.clientHost.cpuCores).toBeGreaterThan(0)
    expect(env.clientHost.totalMemoryBytes).toBeGreaterThan(0)
    expect(env.clientHost.platform).not.toBe("")
    expect(env.server.logicalCores).toBeGreaterThan(0)
    expect(env.server.osMemoryTotalBytes).toBeGreaterThan(0)
    expect(env.server.settings["max_threads"]).toBeDefined()
    expect(
      typeof env.harnessDirty === "boolean" || env.harnessDirty === null,
    ).toBe(true)
    expect(env.capturedAt).toMatch(/^\d{4}-/)
    expect(Object.keys(env.buildOptions).length).toBeGreaterThan(0)
    expect(report.params).toEqual(params)
    expect(report.dictionary.layout).toBe("complex_key_hashed")
    expect(report.dictionary.bytesAllocated).toBeGreaterThan(0)
    expect(report.load?.uniqueEvents).toBe(params.rows)
    expect(report.load?.distinctUsers).toBeGreaterThan(0)
    expect(report.load?.batchSize).toBe(params.batchSize)
    expect(report.load?.insertConcurrency).toBe(1)
    expect(report.orderSeed).toBe("")
    expect(report.warmRuns).toBe(1)
    expect(report.queryTimeoutSeconds).toBe(600)
    expect(report.queryMaxMemoryBytes).toBe(5_000_000_000)
    const peaks = Object.values(report.load?.peakInsertMemoryBytes ?? {})
    expect(peaks.length).toBeGreaterThanOrEqual(CANDIDATE_NAMES.length + 1)
    expect(Math.min(...peaks)).toBeGreaterThan(0)
    expect(report.candidates.map((c) => c.name)).toEqual([...CANDIDATE_NAMES])
    expect(report.candidates[0]?.partitionBy).toBe("toYYYYMM(timestamp)")
    expect(report.candidates[3]?.partitionBy).toBeNull()
    expect(report.coldCaches).toContain("SYSTEM DROP QUERY CONDITION CACHE")
    expect(report.notes.join(" ")).toContain("never merged")
    expect(Object.keys(report.mergeWaits).sort()).toEqual([
      "settled",
      "unmerged",
    ])
    expect(report.complete).toBe(true)
    expect(Object.keys(report.tables).sort()).toEqual(["settled", "unmerged"])
    const unmerged = report.tables["unmerged"]?.find(
      (s) => s.table === "events_k1",
    )
    const settled = report.tables["settled"]?.find(
      (s) => s.table === "events_k1",
    )
    expect(unmerged?.rows).toBeGreaterThan(settled?.rows ?? 0)
    expect(unmerged?.maxPartsPerPartition).toBeGreaterThan(1)
    const markdown = renderMarkdown(report)
    expect(markdown).toContain("| candidate | state | mode |")
    expect(markdown).toContain("ClickHouse server:")
    expect(markdown).toContain("Client host (not the server)")
    expect(markdown).toContain("not comparable across read modes")
    expect(markdown).toContain("never merged")
  })

  it("randomises and records the execution order, and writes progress incrementally", () => {
    const order = report.executionOrder["settled"] ?? []
    expect(order).toHaveLength(report.measurements.length / 2)
    expect(order).not.toEqual([...order].sort())
    const settled = report.measurements.filter((m) => m.state === "settled")
    for (const m of settled) {
      expect(order[m.order]).toBe(
        `${m.candidate}/${m.mode}/${m.query}/${m.joinForm}`,
      )
    }
    expect(progress.length).toBeGreaterThan(2)
    expect(progress.slice(0, -1).every((p) => !p.complete)).toBe(true)
    expect(progress.at(-1)?.complete).toBe(true)
    expect(progress[0]?.measurements).toBeLessThan(report.measurements.length)
  })

  it("waits for merges and times queries out as explicit errors", async () => {
    const wait = await waitForMerges(client, database)
    expect(wait.polls).toBeGreaterThan(0)
    let n = 0
    const result = await measure(
      client,
      "SELECT count() AS n FROM (SELECT sleepEachRow(0.01) AS x FROM numbers(100) WHERE x = 0)",
      () => `${newRunId()}:${n++}`,
      1,
      0.1,
      5_000_000_000,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/TIMEOUT_EXCEEDED/)
    await expect(
      measure(client, "SELECT nonsense(", () => "x:0", 0, 5, 5_000_000_000),
    ).rejects.toThrow()
  })

  it("turns a memory-limit error into an explicit error entry", async () => {
    const result = await measure(
      client,
      "SELECT groupArray(number) FROM numbers(10000000) FORMAT Null",
      () => `${newRunId()}:m`,
      0,
      60,
      1_000_000,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/MEMORY_LIMIT_EXCEEDED/)
  })

  it("still records the error when attaching timings fails", async () => {
    const seen: BenchReport[] = []
    await expect(
      runBenchmark(client, params, {
        ...options,
        database: "baliset_bench_test_does_not_exist",
        attachLogs: () => Promise.reject(new Error("query_log unavailable")),
        onProgress: (r) => {
          seen.push(structuredClone(r))
        },
      }),
    ).rejects.toThrow()
    const last = seen.at(-1)
    expect(last?.complete).toBe(false)
    expect(last?.error).toBeTruthy()
    expect(last?.timingsError).toMatch(/query_log unavailable/)
  })

  it("records a failed run with complete=false and the error", async () => {
    const seen: { complete: boolean; error?: string }[] = []
    await expect(
      runBenchmark(client, params, {
        ...options,
        database: "baliset_bench_test_does_not_exist",
        onProgress: (r) => {
          seen.push({
            complete: r.complete,
            ...(r.error ? { error: r.error } : {}),
          })
        },
      }),
    ).rejects.toThrow()
    expect(seen.at(-1)?.complete).toBe(false)
    expect(seen.at(-1)?.error).toBeTruthy()
  })

  it("settled tables have one part per partition and the unique row count", async () => {
    const stats = await tableStats(client, database)
    assertSettled(stats, ["events_truth"], params.rows)
    expect(settledProblems(stats, CANDIDATE_NAMES, params.rows)).toEqual([])
  })

  it("fails when parts per partition exceed the limit while merges are stopped", async () => {
    await expect(assertPartsWithinLimit(client, database, 0)).rejects.toThrow(
      /raise --batch-size/,
    )
    await expect(
      assertPartsWithinLimit(client, database),
    ).resolves.toBeUndefined()
  })

  it("normalises the raw funnel the same way for each form", async () => {
    const spec = specs.find((s) => s.id === "funnel3_env")
    expect(spec && normalize(spec, [{ level: "2", users: "3" }])).toEqual([
      3, 3, 0,
    ])
  })

  it("fails the unmerged state when the tables no longer match the load", async () => {
    // Settled tables (earlier test) no longer match what the load recorded.
    await expect(
      runBenchmark(client, params, { ...options, states: ["unmerged"] }),
    ).rejects.toThrow(/re-run generate-and-load/)
  }, 120_000)

  it("fails the run when a candidate lost rows (lightweight delete keeps masked rows in the part, so either check may fire)", async () => {
    await client.command({
      query: `DELETE FROM \`${database}\`.\`events_k2\` WHERE event_name = 'page_view' SETTINGS mutations_sync = 2`,
    })
    await expect(
      runBenchmark(client, params, { ...options, states: ["settled"] }),
    ).rejects.toThrow(
      /not settled: events_k2: \d+ rows, expected 4000|Ground-truth mismatch: candidate=events_k2/,
    )
  }, 120_000)

  it("fails the ground-truth check when a candidate has the right row count but wrong content", async () => {
    // Put the deleted rows back under another event name: same count, wrong answers.
    await client.command({
      query: `INSERT INTO \`${database}\`.\`events_k2\` SELECT * REPLACE ('other_evt' AS event_name) FROM \`${database}\`.events_truth WHERE event_name = 'page_view'`,
    })
    await expect(
      runBenchmark(client, params, { ...options, states: ["settled"] }),
    ).rejects.toThrow(/Ground-truth mismatch: candidate=events_k2/)
  }, 120_000)

  it("clean drops only matching baliset_bench databases", async () => {
    const id = randomUUID().replaceAll("-", "").slice(0, 8)
    const prefix = `baliset_bench_test_clean_${id}`
    const names = [`${prefix}_a`, `${prefix}_b`, `baliset_test_keep_${id}`]
    for (const n of names) {
      await client.command({ query: `CREATE DATABASE \`${n}\`` })
    }
    try {
      expect((await cleanBenchDatabases(client, prefix)).sort()).toEqual([
        `${prefix}_a`,
        `${prefix}_b`,
      ])
      const rows = await (
        await client.query({
          query: `SELECT name FROM system.databases WHERE name = {n:String}`,
          query_params: { n: names[2] },
          format: "JSONEachRow",
        })
      ).json<{ name: string }>()
      expect(rows).toHaveLength(1)
      await expect(cleanBenchDatabases(client, "baliset")).rejects.toThrow(
        /Refusing/,
      )
    } finally {
      for (const n of names) {
        await client.command({ query: `DROP DATABASE IF EXISTS \`${n}\`` })
      }
    }
  })
})

describe.skipIf(!adminUrl)("opt-in candidate and read mode", () => {
  const database = `baliset_bench_test_optin_${randomUUID().replaceAll("-", "")}`
  const tiny = resolveParams({
    rows: 1500,
    users: 150,
    seed: 11,
    days: 60,
    projects: 2,
    retryShare: 0.15,
    linkDensity: 0.5,
    batchSize: 700,
  })
  const tinySpecs = benchSpecs(benchTargets(tiny))
  let client: ClickHouseClient

  beforeAll(async () => {
    const url = adminUrl ?? ""
    client = createBenchClient(url)
    await loadBench(
      client,
      tiny,
      database,
      undefined,
      dictionaryCredentials(url),
      1,
      ["events_k3", "events_k3_nopart"],
    )
  }, 120_000)
  afterAll(async () => {
    try {
      await dropBenchDatabase(client, database)
    } finally {
      await client.close()
    }
  })

  it("creates exactly the named candidates, K3 unpartitioned without partitions", async () => {
    const tables = (await tableStats(client, database)).map((s) => s.table)
    expect(tables).toContain("events_k3_nopart")
    expect(tables).toContain("events_k3")
    expect(tables).not.toContain("events_k1")
    const nopart = (await tableStats(client, database)).find(
      (s) => s.table === "events_k3_nopart",
    )
    expect(nopart?.partitions).toBe(1)
  })

  it("final and final_nmp equal the oracle on both candidates, unmerged and settled", async () => {
    const report = await runBenchmark(client, tiny, {
      database,
      candidates: ["events_k3", "events_k3_nopart"],
      modes: ["final", "final_nmp"],
      states: ["unmerged", "settled"],
      warmRuns: 1,
    })
    const data = collectOracleData(tiny)
    expect(report.measurements.length).toBeGreaterThan(0)
    for (const m of report.measurements) {
      expect(m.check, `${m.candidate}/${m.state}/${m.mode}/${m.query}`).toBe(
        "ok",
      )
      expect(
        m.sql.includes("do_not_merge_across_partitions_select_final"),
      ).toBe(m.mode === "final_nmp")
    }
    for (const spec of tinySpecs) {
      expect(oracleResult(data, spec)).toBeDefined()
    }
    expect(new Set(report.measurements.map((m) => m.mode))).toEqual(
      new Set(["final", "final_nmp"]),
    )
    expect(new Set(report.measurements.map((m) => m.candidate))).toEqual(
      new Set(["events_k3", "events_k3_nopart"]),
    )
    expect(report.skippedStates).toEqual([])
  }, 120_000)
})

describe.skipIf(!adminUrl)("primary key prefix candidate", () => {
  const database = `baliset_bench_test_pk_${randomUUID().replaceAll("-", "")}`
  const tiny = resolveParams({
    rows: 1500,
    users: 150,
    seed: 13,
    days: 60,
    projects: 2,
    retryShare: 0.15,
    linkDensity: 0.5,
    batchSize: 700,
  })
  let client: ClickHouseClient

  beforeAll(async () => {
    const url = adminUrl ?? ""
    client = createBenchClient(url)
    await loadBench(
      client,
      tiny,
      database,
      undefined,
      dictionaryCredentials(url),
      1,
      ["events_k3", "events_k3_pk"],
    )
  }, 120_000)
  afterAll(async () => {
    try {
      await dropBenchDatabase(client, database)
    } finally {
      await client.close()
    }
  })

  it("matches the oracle in none and final_nmp, with a smaller primary index", async () => {
    const report = await runBenchmark(client, tiny, {
      database,
      candidates: ["events_k3", "events_k3_pk"],
      modes: ["none", "final_nmp"],
      states: ["settled"],
      warmRuns: 1,
    })
    expect(report.measurements.length).toBeGreaterThan(0)
    for (const m of report.measurements) {
      expect(m.check, `${m.candidate}/${m.state}/${m.mode}/${m.query}`).toBe(
        "ok",
      )
    }
    expect(new Set(report.measurements.map((m) => m.candidate))).toEqual(
      new Set(["events_k3", "events_k3_pk"]),
    )
    const stats = report.tables["settled"] ?? []
    const k3 = stats.find((s) => s.table === "events_k3")
    const pk = stats.find((s) => s.table === "events_k3_pk")
    expect(k3?.primaryKeyBytes).toBeGreaterThan(0)
    expect(pk?.primaryKeyBytes).toBeGreaterThan(0)
    expect(pk?.primaryKeyBytes).toBeLessThanOrEqual(k3?.primaryKeyBytes ?? 0)
    expect(pk?.marks).toBe(k3?.marks)
    expect(k3?.primaryKeyDiskBytes).toBeGreaterThan(0)
    expect(pk?.primaryKeyDiskBytes).toBeGreaterThan(0)
    const markdown = renderMarkdown(report)
    expect(markdown).toContain("primary index in memory KiB")
    expect(markdown).toContain("primary index on disk KiB")
  }, 120_000)
})
