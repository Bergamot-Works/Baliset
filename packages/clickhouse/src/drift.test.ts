import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { StoredEvent } from "@baliset/schema"

import {
  type ColumnRow,
  type DriftConfig,
  type FieldDescriptor,
  findDrift,
} from "./drift"
import { queryRows } from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]

// Fields that intentionally are not columns, and columns that intentionally
// have no field. Both start empty; do not add to them to silence a failure
// without a decision.
const STORED_ONLY: readonly string[] = []
const COLUMN_ONLY: readonly string[] = []

// Field -> ClickHouse type as reported by system.columns. A new StoredEvent
// field without an entry here fails the test.
const EXPECTED_TYPES: Record<string, string> = {
  project_id: "UUID",
  environment: "LowCardinality(String)",
  event_id: "UUID",
  event_name: "LowCardinality(String)",
  timestamp: "DateTime64(3, 'UTC')",
  received_at: "DateTime64(3, 'UTC')",
  distinct_id: "String",
  anonymous_id: "String",
  session_id: "String",
  properties: "JSON",
  user_properties: "JSON",
  groups: "Map(String, String)",
  context: "JSON",
  plan_version: "UInt32",
}

const CONFIG: DriftConfig = {
  expectedTypes: EXPECTED_TYPES,
  storedOnly: STORED_ONLY,
  columnOnly: COLUMN_ONLY,
}

// Convention: no Nullable columns. An optional or nullable StoredEvent field
// is a column with a DEFAULT ('' means absent, 0 means unplanned). Required
// fields have no default.
function storedEventFields(): FieldDescriptor[] {
  return Object.entries(StoredEvent.shape).map(([name, schema]) => ({
    name,
    absentable: schema.isOptional() || schema.isNullable(),
  }))
}

describe("findDrift (fabricated inputs)", () => {
  const fields: FieldDescriptor[] = [
    { name: "event_id", absentable: false },
    { name: "session_id", absentable: true },
  ]
  const good: ColumnRow[] = [
    { name: "event_id", type: "UUID", default_kind: "" },
    { name: "session_id", type: "String", default_kind: "DEFAULT" },
  ]
  const config: DriftConfig = {
    expectedTypes: { event_id: "UUID", session_id: "String" },
    storedOnly: [],
    columnOnly: [],
  }

  it("reports nothing when both sides agree", () => {
    expect(findDrift(fields, good, config)).toEqual([])
  })

  it("reports a missing column", () => {
    const problems = findDrift(fields, good.slice(0, 1), config)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('"session_id" has no column')
  })

  it("reports an extra column", () => {
    const extra = [...good, { name: "ghost", type: "String", default_kind: "" }]
    const problems = findDrift(fields, extra, config)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('Column "ghost" has no StoredEvent field')
  })

  it("reports a wrong type", () => {
    const wrong = [
      { name: "event_id", type: "String", default_kind: "" },
      good[1] as ColumnRow,
    ]
    const problems = findDrift(fields, wrong, config)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("has type String but UUID is expected")
  })

  it("reports a Nullable column", () => {
    const nullable = [
      good[0] as ColumnRow,
      {
        name: "session_id",
        type: "Nullable(String)",
        default_kind: "DEFAULT",
      },
    ]
    const problems = findDrift(fields, nullable, config)
    expect(problems.some((p) => p.includes("is Nullable"))).toBe(true)
  })

  it("reports a missing default on an optional field", () => {
    const noDefault = [
      good[0] as ColumnRow,
      { name: "session_id", type: "String", default_kind: "" },
    ]
    const problems = findDrift(fields, noDefault, config)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("has no DEFAULT")
  })

  it("allows optional JSON and Map columns without a default", () => {
    const f: FieldDescriptor[] = [
      { name: "a", absentable: true },
      { name: "b", absentable: true },
    ]
    const c: ColumnRow[] = [
      { name: "a", type: "JSON", default_kind: "" },
      { name: "b", type: "Map(String, String)", default_kind: "" },
    ]
    const cfg = {
      ...config,
      expectedTypes: { a: "JSON", b: "Map(String, String)" },
    }
    expect(findDrift(f, c, cfg)).toEqual([])
  })

  it("reports a Nullable column even without a default", () => {
    const f: FieldDescriptor[] = [{ name: "a", absentable: true }]
    const c: ColumnRow[] = [
      { name: "a", type: "Nullable(String)", default_kind: "" },
    ]
    const problems = findDrift(f, c, {
      ...config,
      expectedTypes: { a: "Nullable(String)" },
    })
    expect(problems.some((p) => p.includes("is Nullable"))).toBe(true)
  })

  it("reports a default on a required field", () => {
    const withDefault = [
      { name: "event_id", type: "UUID", default_kind: "DEFAULT" },
      good[1] as ColumnRow,
    ]
    const problems = findDrift(fields, withDefault, config)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("required field")
  })

  it("reports a field with no expected type entry", () => {
    const problems = findDrift(fields, good, {
      ...config,
      expectedTypes: { event_id: "UUID" },
    })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("no entry in the expected type mapping")
  })

  it("honours the allow-lists", () => {
    const extra = [...good, { name: "ghost", type: "String", default_kind: "" }]
    expect(
      findDrift(fields, extra, { ...config, columnOnly: ["ghost"] }),
    ).toEqual([])
    expect(
      findDrift(fields, good.slice(0, 1), {
        ...config,
        storedOnly: ["session_id"],
      }),
    ).toEqual([])
  })
})

describe.skipIf(!adminUrl)("StoredEvent and events table drift", () => {
  let temp: TempDatabase

  beforeAll(async () => {
    temp = await withTempDatabase()
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  it("uses the events dedupe key for held payloads and rollup dimensions for counts", async () => {
    const rows = await queryRows<{ name: string; sorting_key: string }>(
      temp.client,
      "SELECT name,sorting_key FROM system.tables WHERE database=currentDatabase() AND name IN ('events','quarantined_events','violations','observed_events')",
    )
    const keys = Object.fromEntries(
      rows.map(({ name, sorting_key }) => [name, sorting_key]),
    )
    expect(keys["quarantined_events"]).toBe(keys["events"])
    expect(keys["violations"]).toBe(
      "project_id, day, event_name, plan_version, rule",
    )
    expect(keys["observed_events"]).toBe(
      "project_id, event_name, property_name",
    )
  })

  it("has no drift", async () => {
    const columns = await queryRows<ColumnRow>(
      temp.client,
      `SELECT name, type, default_kind FROM system.columns WHERE database = '${temp.database}' AND table = 'events' ORDER BY position`,
    )
    expect(findDrift(storedEventFields(), columns, CONFIG)).toEqual([])
  })
})
