import { randomUUID } from "node:crypto"

import type { ClickHouseClient } from "@clickhouse/client"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { CANDIDATE_NAMES, TRUTH_TABLE } from "./candidates"
import { benchTargets, type GeneratorParams, resolveParams } from "./generator"
import {
  cleanBenchDatabases,
  createBenchClient,
  dictionaryCredentials,
  dropBenchDatabase,
  loadBench,
  type LoadSummary,
  readParams,
} from "./loader"
import { collectOracleData, oracleResult } from "./oracle"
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
    report = await runBenchmark(client, params, options)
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
    const m = report.measurements[0]
    expect(m?.cold.queryDurationMs).not.toBeNull()
    expect(m?.cold.readRows).not.toBeNull()
    expect(m?.cold.readBytes).not.toBeNull()
    expect(m?.cold.memoryUsage).not.toBeNull()
    expect(m?.warm).toHaveLength(1)
    expect(Number.isNaN(m?.medianWarmQueryMs)).toBe(false)
    expect(report.environment.clickhouseVersion).toMatch(/^\d+\./)
    expect(report.environment.node.cpuCores).toBeGreaterThan(0)
    expect(report.environment.node.totalMemoryBytes).toBeGreaterThan(0)
    expect(report.environment.node.platform).not.toBe("")
    expect(report.environment.capturedAt).toMatch(/^\d{4}-/)
    expect(Object.keys(report.environment.buildOptions).length).toBeGreaterThan(
      0,
    )
    expect(report.params).toEqual(params)
    expect(report.dictionaryLayout).toBe("complex_key_hashed")
    expect(Object.keys(report.tables).sort()).toEqual(["settled", "unmerged"])
    const unmerged = report.tables["unmerged"]?.find(
      (s) => s.table === "events_k1",
    )
    const settled = report.tables["settled"]?.find(
      (s) => s.table === "events_k1",
    )
    expect(unmerged?.rows).toBeGreaterThan(settled?.rows ?? 0)
    const markdown = renderMarkdown(report)
    expect(markdown).toContain("| candidate | state | mode |")
    expect(markdown).toContain("unmerged")
  })

  it("normalises the raw funnel the same way for each form", async () => {
    const spec = specs.find((s) => s.id === "funnel3_env")
    expect(spec && normalize(spec, [{ level: "2", users: "3" }])).toEqual([
      3, 3, 0,
    ])
  })

  it("fails the run when a candidate is corrupted", async () => {
    await client.command({
      query: `DELETE FROM \`${database}\`.\`events_k2\` WHERE event_name = 'page_view' SETTINGS mutations_sync = 2`,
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
