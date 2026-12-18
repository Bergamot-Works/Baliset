import { readFileSync } from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { migrationsDir } from "./sql-files"
import {
  applyMigrations,
  count,
  insertEvents,
  makeEvent,
  queryRows,
} from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]

describe.skipIf(!adminUrl)("events dedupe (merge-time)", () => {
  let temp: TempDatabase
  const ev = () => `${temp.database}.events`

  beforeAll(async () => {
    temp = await withTempDatabase()
    await applyMigrations(temp.client)
    await temp.client.command({ query: `SYSTEM STOP MERGES ${ev()}` })
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  async function reset(): Promise<void> {
    await temp.client.command({ query: `TRUNCATE TABLE ${ev()}` })
  }
  async function optimize(): Promise<void> {
    // OPTIMIZE needs merges to be allowed for this table.
    await temp.client.command({ query: `SYSTEM START MERGES ${ev()}` })
    await temp.client.command({ query: `OPTIMIZE TABLE ${ev()} FINAL` })
    await temp.client.command({ query: `SYSTEM STOP MERGES ${ev()}` })
  }

  it("dedupes an identical event inserted twice on FINAL and after merge", async () => {
    await reset()
    const e = makeEvent()
    await insertEvents(temp.client, [e])
    await insertEvents(temp.client, [e])
    expect(await count(temp.client, ev())).toBe(2)
    expect(await count(temp.client, `${ev()} FINAL`)).toBe(1)
    await optimize()
    expect(await count(temp.client, ev())).toBe(1)
  })

  it("keeps the row with the highest received_at", async () => {
    await reset()
    const original = makeEvent({ properties: { v: "original" } })
    const retry = makeEvent({
      received_at: "2026-12-10 10:05:00.000",
      properties: { v: "retry" },
    })
    await insertEvents(temp.client, [original])
    await insertEvents(temp.client, [retry])
    expect(await count(temp.client, ev())).toBe(2)
    await optimize()
    const rows = await queryRows<{ received_at: string; v: string }>(
      temp.client,
      `SELECT toString(received_at) AS received_at, toString(properties.v) AS v FROM ${ev()}`,
    )
    expect(rows).toEqual([
      { received_at: "2026-12-10 10:05:00.000", v: "retry" },
    ])
  })

  it.each([
    ["retry then original", true],
    ["original then retry", false],
  ])("is order independent (%s)", async (_label, retryFirst) => {
    await reset()
    const original = makeEvent()
    const retry = makeEvent({ received_at: "2026-12-10 10:05:00.000" })
    const order = retryFirst ? [retry, original] : [original, retry]
    for (const e of order) await insertEvents(temp.client, [e])
    expect(await count(temp.client, ev())).toBe(2)
    await optimize()
    const rows = await queryRows<{ received_at: string }>(
      temp.client,
      `SELECT toString(received_at) AS received_at FROM ${ev()}`,
    )
    expect(rows).toEqual([{ received_at: "2026-12-10 10:05:00.000" }])
  })

  // Retry invariant (D10): a retry must resend the identical timestamp date
  // (the sort key uses toDate(timestamp)), event_name and distinct_id;
  // environment comes from the API key. Anything else is a distinct row. These tests all reuse the
  // same event_id, so they do not guard event_id being in the sort key; the
  // overlapping-batch test below does (distinct event_ids stay distinct).
  describe("retry invariant: a retry must resend identical timestamp date, event_name, distinct_id and environment", () => {
    it("a resend with a different timestamp (different day) is a distinct row", async () => {
      await reset()
      await insertEvents(temp.client, [makeEvent()])
      await insertEvents(temp.client, [
        makeEvent({ timestamp: "2026-12-11 10:00:00.000" }),
      ])
      expect(await count(temp.client, ev())).toBe(2)
      await optimize()
      expect(await count(temp.client, ev())).toBe(2)
    })

    it("a resend that differs only in time of day within the same date dedupes", async () => {
      await reset()
      await insertEvents(temp.client, [makeEvent()])
      await insertEvents(temp.client, [
        makeEvent({
          timestamp: "2026-12-10 18:30:00.000",
          received_at: "2026-12-10 18:30:01.000",
        }),
      ])
      expect(await count(temp.client, ev())).toBe(2)
      await optimize()
      // The sort key holds toDate(timestamp), not the full timestamp.
      expect(await count(temp.client, ev())).toBe(1)
    })

    it("a resend with a different event_name is a distinct row", async () => {
      await reset()
      await insertEvents(temp.client, [makeEvent()])
      await insertEvents(temp.client, [makeEvent({ event_name: "click" })])
      expect(await count(temp.client, ev())).toBe(2)
      await optimize()
      expect(await count(temp.client, ev())).toBe(2)
    })

    it("a resend with a different distinct_id is a distinct row", async () => {
      await reset()
      await insertEvents(temp.client, [makeEvent()])
      await insertEvents(temp.client, [makeEvent({ distinct_id: "u2" })])
      expect(await count(temp.client, ev())).toBe(2)
      await optimize()
      expect(await count(temp.client, ev())).toBe(2)
    })

    it("a resend with a different environment is a distinct row", async () => {
      await reset()
      await insertEvents(temp.client, [makeEvent()])
      await insertEvents(temp.client, [makeEvent({ environment: "staging" })])
      expect(await count(temp.client, ev())).toBe(2)
      await optimize()
      expect(await count(temp.client, ev())).toBe(2)
    })
  })

  it("dedupes a retried event in an overlapping batch", async () => {
    await reset()
    const a = makeEvent({ event_id: "00000000-0000-7000-8000-00000000000a" })
    const b = makeEvent({ event_id: "00000000-0000-7000-8000-00000000000b" })
    const c = makeEvent({ event_id: "00000000-0000-7000-8000-00000000000c" })
    await insertEvents(temp.client, [a, b])
    await insertEvents(temp.client, [b, c])
    expect(await count(temp.client, ev())).toBe(4)
    await optimize()
    expect(await count(temp.client, ev())).toBe(3)
  })

  it("has the expected sorting and partition keys", async () => {
    const rows = await queryRows<{
      sorting_key: string
      partition_key: string
    }>(
      temp.client,
      `SELECT sorting_key, partition_key FROM system.tables WHERE database = '${temp.database}' AND name = 'events'`,
    )
    expect(rows).toEqual([
      {
        sorting_key:
          "project_id, environment, event_name, toDate(timestamp), distinct_id, event_id",
        partition_key: "toYYYYMM(timestamp)",
      },
    ])
  })

  it("does not configure insert deduplication in the events DDL", () => {
    const sql = readFileSync(join(migrationsDir, "0001_events.sql"), "utf8")
    expect(sql).not.toContain("non_replicated_deduplication_window")
  })
})
