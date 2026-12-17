import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  candidateDdl,
  CANDIDATES,
  EVENT_COLUMNS,
  identityDictionaryDdl,
} from "./candidates"
import { benchTargets, resolveParams } from "./generator"
import { assertBenchDatabase, scrubPassword } from "./loader"
import {
  benchSpecs,
  buildSql,
  IDENTITY_FORMS,
  joinFormsFor,
  lit,
  READ_MODES,
} from "./queries"

const specs = benchSpecs(benchTargets(resolveParams({ rows: 100 })))
const k1 = CANDIDATES[0]
const ctx = {
  database: "baliset_bench_x",
  table: "events_k1",
  dedupeKey: k1?.orderBy ?? [],
}

function sql(id: string, mode: (typeof READ_MODES)[number], joinForm = "none") {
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

  it("filters environment only for the environment queries", () => {
    expect(sql("funnel3_env", "none")).toContain("e.environment = 'production'")
    expect(sql("funnel3_allenv", "none")).not.toContain("environment =")
    expect(sql("retention7_allenv", "limit1by")).not.toContain("environment =")
  })

  it("builds the three identity forms null-safely", () => {
    const join = sql("funnel3_env_identity", "none", "join")
    const any = sql("funnel3_env_identity", "none", "any_join")
    const dict = sql("funnel3_env_identity", "none", "dict")
    expect(join).toContain(" LEFT JOIN (SELECT anonymous_id")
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
