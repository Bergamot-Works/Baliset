import { readFileSync } from "node:fs"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"

import type { ClickHouseClient } from "@clickhouse/client"
import { describe, expect, it } from "vitest"

import { heapWarning, USAGE } from "./args"
import {
  type Candidate,
  CANDIDATE_NAMES,
  candidateDdl,
  CANDIDATES,
  EVENT_COLUMNS,
  identityDictionaryDdl,
  identityLinksDdl,
  identityMappingViewDdl,
  OPT_IN_CANDIDATES,
  q,
} from "./candidates"
import { benchTargets, resolveParams } from "./generator"
import {
  assertBenchDatabase,
  insertRows,
  isTransientOptimizeError,
  parseTableStatRows,
  scrubPassword,
  settledProblems,
  type TableStat,
} from "./loader"
import {
  benchSpecs,
  buildSql,
  IDENTITY_FORMS,
  joinFormsFor,
  lit,
  READ_MODES,
  type ReadMode,
} from "./queries"
import {
  classifyOvercount,
  renderTableSizes,
  seededShuffle,
  unmergedMismatches,
} from "./runner"

const specs = benchSpecs(benchTargets(resolveParams({ rows: 100 })))
const k1 = CANDIDATES[0]
const ctx = {
  database: "baliset_bench_x",
  table: "events_k1",
  dedupeKey: k1?.orderBy ?? [],
}

function sql(id: string, mode: ReadMode, joinForm = "none") {
  const spec = specs.find((s) => s.id === id)
  if (!spec) throw new Error(id)
  return buildSql(spec, {
    ...ctx,
    mode,
    joinForm: joinForm as (typeof IDENTITY_FORMS)[number] | "none",
  })
}

describe("query building", () => {
  it("reads the table as is, with FINAL, or with LIMIT 1 BY on the sort key", () => {
    expect(sql("funnel3_env", "none")).toContain(
      "FROM `baliset_bench_x`.`events_k1` AS e WHERE",
    )
    expect(sql("funnel3_env", "none")).not.toContain("FINAL")
    expect(sql("funnel3_env", "final")).toContain(
      "FROM `baliset_bench_x`.`events_k1` AS e FINAL WHERE",
    )
    const limit = sql("funnel3_env", "limit1by")
    expect(limit).toContain(
      "ORDER BY received_at DESC LIMIT 1 BY project_id, environment, toDate(timestamp), event_name, distinct_id, event_id",
    )
    expect(limit).not.toContain("FINAL")
  })

  it("adds the partition setting to final_nmp only", () => {
    const setting = "do_not_merge_across_partitions_select_final = 1"
    expect(sql("funnel3_env", "final_nmp")).toContain(
      "FROM `baliset_bench_x`.`events_k1` AS e FINAL WHERE",
    )
    expect(sql("trend_env", "final_nmp")).toMatch(
      new RegExp(` SETTINGS ${setting}$`),
    )
    expect(sql("funnel3_env_identity", "final_nmp", "join")).toContain(
      `SETTINGS join_use_nulls = 1, ${setting}`,
    )
    for (const mode of READ_MODES) {
      expect(sql("trend_env", mode)).not.toContain("do_not_merge")
    }
    expect(sql("funnel3_env_identity", "final", "join")).toMatch(
      /SETTINGS join_use_nulls = 1$/,
    )
  })

  it("filters environment only for the environment queries", () => {
    expect(sql("funnel3_env", "none")).toContain("e.environment = 'production'")
    expect(sql("funnel3_allenv", "none")).not.toContain("environment =")
    expect(sql("retention7_allenv", "limit1by")).not.toContain("environment =")
  })

  it("builds the three identity forms null-safely", () => {
    const join = sql("funnel3_env_identity", "none", "join")
    const any = sql("funnel3_env_identity", "none", "any_join")
    const dict = sql("funnel3_env_identity", "none", "dict")
    expect(join).toContain(" LEFT JOIN (SELECT environment, anonymous_id")
    expect(join).not.toContain("ANY LEFT JOIN")
    expect(any).toContain("ANY LEFT JOIN")
    for (const s of [join, any]) {
      expect(s).toContain("coalesce(m.distinct_id, e.distinct_id)")
      expect(s).toContain("SETTINGS join_use_nulls = 1")
    }
    expect(dict).toContain("dictGetOrDefault('baliset_bench_x.identity_dict'")
    expect(dict).not.toContain("JOIN")
  })

  it("gives only identity queries the three join forms", () => {
    for (const s of specs) {
      expect(joinFormsFor(s)).toEqual(
        s.identity ? [...IDENTITY_FORMS] : ["none"],
      )
    }
    expect(specs.filter((s) => s.identity)).toHaveLength(2)
    expect(specs.map((s) => s.id)).toContain("trend_allenv")
  })

  it("escapes literals", () => {
    expect(lit("a'b\\c")).toBe("'a\\'b\\\\c'")
  })
})

describe("candidates", () => {
  it("uses the columns of sql/0001_events.sql", () => {
    const file = readFileSync(
      fileURLToPath(new URL("../sql/0001_events.sql", import.meta.url)),
      "utf8",
    )
    const columns = file.slice(
      file.indexOf("(\n") + 2,
      file.indexOf("\n)\nENGINE"),
    )
    expect(EVENT_COLUMNS.trim()).toBe(columns.trim())
  })

  it("builds the identity tables and view from sql/0002 and sql/0005", () => {
    const sql = (file: string) =>
      readFileSync(
        fileURLToPath(new URL(`../sql/${file}`, import.meta.url)),
        "utf8",
      )
    const db = q("baliset_bench_x")
    // Only the names, the database qualifier, IF NOT EXISTS and the trailing
    // semicolon legitimately differ; whitespace is collapsed.
    const fromBench = (ddl: string) =>
      ddl
        .replaceAll(`${db}.`, "")
        .replaceAll("identity_links_bench", "identity_links")
        .replaceAll("identity_overrides_bench", "identity_overrides")
        .replaceAll("identity_mapping_bench", "identity_mapping")
        .replace(/\s+/g, " ")
        .trim()
    const fromSql = (ddl: string) =>
      ddl
        .replace(" IF NOT EXISTS", "")
        .replace(/;\s*$/, "")
        .replace(/\s+/g, " ")
        .trim()
    expect(fromBench(identityLinksDdl("baliset_bench_x"))).toBe(
      fromSql(sql("0002_identity_links.sql")),
    )
    expect(fromBench(identityMappingViewDdl("baliset_bench_x"))).toBe(
      fromSql(sql("0005_identity_mapping_view.sql")),
    )
  })

  it("matches the specified keys and partitioning", () => {
    const ddl = (name: string) => {
      const c = CANDIDATES.find((x) => x.name === name)
      if (!c) throw new Error(name)
      return candidateDdl("baliset_bench_x", c)
    }
    expect(ddl("events_k1")).toContain(
      "PARTITION BY toYYYYMM(timestamp)\nORDER BY (project_id, environment, toDate(timestamp), event_name, distinct_id, event_id)",
    )
    expect(ddl("events_k2")).toContain(
      "ORDER BY (project_id, event_name, toDate(timestamp), distinct_id, event_id)",
    )
    expect(ddl("events_k2")).not.toContain("environment,")
    expect(ddl("events_k3")).toContain(
      "ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)",
    )
    expect(ddl("events_k1_nopart")).not.toContain("PARTITION BY")
    for (const c of CANDIDATES) {
      expect(ddl(c.name)).toContain("ReplacingMergeTree(received_at)")
    }
  })

  it("defines events_k3_nopart as K3 without partitioning, opt-in", () => {
    const c = OPT_IN_CANDIDATES.find((x) => x.name === "events_k3_nopart")
    if (!c) throw new Error("events_k3_nopart")
    const ddl = candidateDdl("baliset_bench_x", c)
    expect(ddl).not.toContain("PARTITION BY")
    expect(ddl).toContain(
      "ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)",
    )
    expect(ddl).toContain("ReplacingMergeTree(received_at)")
    const k3 = CANDIDATES.find((x) => x.name === "events_k3")
    expect(c.orderBy).toEqual(k3?.orderBy)
    expect(CANDIDATES.map((x) => x.name)).not.toContain("events_k3_nopart")
    expect([...CANDIDATE_NAMES]).toEqual([
      "events_k1",
      "events_k2",
      "events_k3",
      "events_k1_nopart",
    ])
    expect([...READ_MODES]).toEqual(["none", "final", "limit1by"])
  })

  it("defines events_k3_pk as K3 with a shorter PRIMARY KEY, opt-in", () => {
    const c = OPT_IN_CANDIDATES.find((x) => x.name === "events_k3_pk")
    if (!c) throw new Error("events_k3_pk")
    const ddl = candidateDdl("baliset_bench_x", c)
    expect(ddl).toContain("PARTITION BY toYYYYMM(timestamp)")
    expect(ddl).toContain("ReplacingMergeTree(received_at)")
    expect(ddl).toContain(
      "ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)\nPRIMARY KEY (project_id, environment, event_name, toDate(timestamp))",
    )
    const k3 = CANDIDATES.find((x) => x.name === "events_k3")
    expect(c.orderBy).toEqual(k3?.orderBy)
    expect(c.partitioned).toBe(true)
    expect(CANDIDATES.map((x) => x.name)).not.toContain("events_k3_pk")
    expect(candidateDdl("baliset_bench_x", k3 as Candidate)).not.toContain(
      "PRIMARY KEY",
    )
  })

  it("maps primary index size and marks from system.parts rows", () => {
    const [a, b] = parseTableStatRows([
      {
        table: "t",
        rows: "10",
        parts: "2",
        compressed: "5",
        uncompressed: "9",
        partitions: "1",
        max_parts: "2",
        pk_bytes: "1234",
        pk_disk_bytes: "321",
        marks: "7",
      },
      {
        table: "u",
        rows: "1",
        parts: "1",
        compressed: "1",
        uncompressed: "1",
        partitions: "1",
        max_parts: "1",
      },
    ])
    expect(a).toMatchObject({
      primaryKeyBytes: 1234,
      primaryKeyDiskBytes: 321,
      marks: 7,
      rows: 10,
    })
    expect(b?.primaryKeyBytes).toBeUndefined()
    expect(b?.primaryKeyDiskBytes).toBeUndefined()
    expect(b?.marks).toBeUndefined()
  })

  it("quotes credentials in the dictionary source", () => {
    expect(
      identityDictionaryDdl("baliset_bench_x", { user: "u", password: "p'w" }),
    ).toContain("USER 'u' PASSWORD 'p\\'w'")
    expect(identityDictionaryDdl("baliset_bench_x")).not.toContain("PASSWORD")
  })
})

describe("database name guard", () => {
  it("accepts baliset_bench names only", () => {
    for (const ok of [
      "baliset_bench",
      "baliset_bench_smoke",
      "baliset_bench_test_ab12",
    ]) {
      expect(() => assertBenchDatabase(ok)).not.toThrow()
    }
    for (const bad of [
      "baliset",
      "default",
      "baliset_test_x",
      "baliset_benchmark-1",
      "x_baliset_bench",
      "baliset_bench`; DROP",
      "",
    ]) {
      expect(() => assertBenchDatabase(bad)).toThrow(/Refusing database/)
    }
  })
})

describe("password scrubbing", () => {
  it("removes the raw and the SQL-escaped form", () => {
    const password = "p'w\\x"
    const escaped = "p\\'w\\\\x"
    const message = `bad: PASSWORD '${escaped}' and ${password}`
    const scrubbed = scrubPassword(message, password)
    expect(scrubbed).not.toContain(escaped)
    expect(scrubbed).not.toContain(password)
    expect(scrubbed).toBe("bad: PASSWORD '***' and ***")
    expect(scrubPassword("nothing", "")).toBe("nothing")
  })
})

describe("insert path", () => {
  it("hands the client a stream, never one giant array or string", async () => {
    const calls: { values: unknown }[] = []
    const fake = {
      insert: (arg: { values: unknown }) => {
        calls.push(arg)
        return Promise.resolve()
      },
    } as unknown as ClickHouseClient
    await insertRows(fake, "baliset_bench_x", "events_k1", [{ a: 1 }, { a: 2 }])
    const values = calls[0]?.values
    expect(values).toBeInstanceOf(Readable)
    expect(Array.isArray(values)).toBe(false)
    expect((values as Readable).readableObjectMode).toBe(true)
  })
})

describe("settled check", () => {
  const stat = (table: string, rows: number, max: number): TableStat => ({
    table,
    rows,
    parts: max * 3,
    compressedBytes: 1,
    uncompressedBytes: 1,
    partitions: 3,
    maxPartsPerPartition: max,
  })
  it("accepts one part per partition with the expected rows", () => {
    expect(
      settledProblems([stat("a", 10, 1), stat("b", 10, 1)], ["a", "b"], 10),
    ).toEqual([])
  })
  it("reports unmerged parts, wrong row counts and missing tables", () => {
    const problems = settledProblems(
      [stat("a", 10, 2), stat("b", 12, 1)],
      ["a", "b", "c"],
      10,
    )
    expect(problems).toHaveLength(3)
    expect(problems[0]).toMatch(/a: 2 active parts/)
    expect(problems[1]).toMatch(/b: 12 rows, expected 10/)
    expect(problems[2]).toMatch(/c: no active parts/)
  })
})

describe("execution order seed", () => {
  it("is reproducible and changes with the order seed", () => {
    const items = Array.from({ length: 30 }, (_, i) => i)
    expect(seededShuffle(items, 1, ":settled")).toEqual(
      seededShuffle(items, 1, ":settled"),
    )
    expect(seededShuffle(items, 1, "a:settled")).not.toEqual(
      seededShuffle(items, 1, "b:settled"),
    )
  })
})

describe("unmerged state check", () => {
  const stat = (table: string, rows: number, parts: number): TableStat => ({
    table,
    rows,
    parts,
    compressedBytes: 1,
    uncompressedBytes: 1,
    partitions: 3,
    maxPartsPerPartition: parts,
  })
  it("passes when rows and parts equal the load", () => {
    expect(
      unmergedMismatches([stat("a", 10, 6)], [stat("a", 10, 6)], ["a"]),
    ).toEqual([])
  })
  it("reports merged, changed and missing tables", () => {
    const problems = unmergedMismatches(
      [stat("a", 10, 6), stat("b", 10, 6), stat("c", 10, 6)],
      [stat("a", 10, 3), stat("b", 9, 6)],
      ["a", "b", "c"],
    )
    expect(problems).toHaveLength(3)
    expect(problems[0]).toMatch(
      /a: 10 rows in 3 parts, load recorded 10 rows in 6 parts/,
    )
    expect(problems[2]).toMatch(/c: missing/)
  })
})

describe("cli help and heap warning", () => {
  it("warns for large batches on a small heap only", () => {
    expect(heapWarning(1_000_000, 4 * 2 ** 30)).toMatch(
      /max-old-space-size=8192/,
    )
    expect(heapWarning(1_000_000, 16 * 2 ** 30)).toBeNull()
    expect(heapWarning(500_000, 2 * 2 ** 30)).toBeNull()
  })
  it("documents drop-after and the heap advice", () => {
    expect(USAGE).toContain("only after a fully successful run")
    expect(USAGE).toContain("--max-old-space-size=8192")
    expect(USAGE).toContain("--query-max-memory")
  })
})

describe("optimize retry classification", () => {
  it("treats socket errors as transient and others not", () => {
    expect(isTransientOptimizeError(new Error("socket hang up"))).toBe(true)
    expect(isTransientOptimizeError(new Error("syntax error"))).toBe(false)
  })
})

describe("classifyOvercount", () => {
  const want = [
    { event_name: "a", events: 10 },
    { event_name: "b", events: 5 },
  ]
  it("labels more events than expected as an overcount", () => {
    expect(
      classifyOvercount(
        [
          { event_name: "a", events: 12 },
          { event_name: "b", events: 5 },
        ],
        want,
      ),
    ).toEqual({ extraEvents: 2 })
  })
  it("treats fewer events or rows than expected as a failure", () => {
    expect(
      classifyOvercount(
        [
          { event_name: "a", events: 9 },
          { event_name: "b", events: 7 },
        ],
        want,
      ),
    ).toBeNull()
    expect(
      classifyOvercount([{ event_name: "a", events: 10 }], want),
    ).toBeNull()
    expect(classifyOvercount([], want)).toBeNull()
    expect(classifyOvercount(want, want)).toBeNull()
  })
  it("treats a wrong funnel or retention result as a failure", () => {
    expect(classifyOvercount([5, 3, 2], [4, 3, 2])).toBeNull()
    expect(classifyOvercount([4, 2], [4, 3])).toBeNull()
    expect(
      classifyOvercount(
        [{ cohort: "2026-01-01", retained: [3, 2] }],
        [{ cohort: "2026-01-01", retained: [2, 1] }],
      ),
    ).toBeNull()
  })
})

describe("renderTableSizes", () => {
  const base = {
    table: "t",
    rows: 1,
    parts: 1,
    compressedBytes: 1,
    uncompressedBytes: 1,
    partitions: 1,
    maxPartsPerPartition: 1,
  }

  it("shows in-memory and on-disk primary index columns, n/a for old files", () => {
    const md = renderTableSizes({
      settled: [
        { ...base, primaryKeyBytes: 2048, primaryKeyDiskBytes: 1024, marks: 5 },
        { ...base, table: "old" },
      ],
    }).join("\n")
    expect(md).toContain("primary index in memory KiB")
    expect(md).toContain("primary index on disk KiB")
    expect(md).toMatch(/\| 2\.0 \| 1\.0 \| 5 \|/)
    expect(md).toMatch(/\| old \|.*\| n\/a \| n\/a \| n\/a \|/)
  })
})
