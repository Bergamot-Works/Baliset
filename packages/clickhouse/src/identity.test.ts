import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  applyMigrations,
  count,
  insertEvents,
  makeEvent,
  newEventId,
  PROJECT_ID,
  queryRows,
} from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]

interface Mapping {
  anonymous_id: string
  distinct_id: string
  conflicting_ids: number
  conflicting_events: number
}

// Raw JSON row: ClickHouse may serialise 64-bit integers as strings or numbers
// depending on output settings, so convert explicitly.
interface RawMapping {
  anonymous_id: string
  distinct_id: string
  conflicting_ids: string | number
  conflicting_events: string | number
}

function parseMapping(row: RawMapping): Mapping {
  return {
    anonymous_id: row.anonymous_id,
    distinct_id: row.distinct_id,
    conflicting_ids: Number(row.conflicting_ids),
    conflicting_events: Number(row.conflicting_events),
  }
}

describe.skipIf(!adminUrl)("identity links and mapping view", () => {
  let temp: TempDatabase
  const db = () => temp.database

  beforeAll(async () => {
    temp = await withTempDatabase()
    await applyMigrations(temp.client)
    // Keep unmerged parts visible in both tables so aggregation and dedupe
    // behaviour is deterministic.
    for (const t of ["events", "identity_links"]) {
      await temp.client.command({ query: `SYSTEM STOP MERGES ${db()}.${t}` })
    }
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  async function reset(): Promise<void> {
    for (const t of ["events", "identity_links", "identity_overrides"]) {
      await temp.client.command({ query: `TRUNCATE TABLE ${db()}.${t}` })
    }
  }
  function link(anonymous_id: string, distinct_id: string, timestamp: string) {
    return makeEvent({
      event_id: newEventId(),
      anonymous_id,
      distinct_id,
      timestamp,
    })
  }
  async function mapping(anonymous_id = "a1"): Promise<Mapping[]> {
    const rows = await queryRows<RawMapping>(
      temp.client,
      `SELECT anonymous_id, distinct_id, conflicting_ids, conflicting_events
       FROM ${db()}.identity_mapping WHERE anonymous_id = '${anonymous_id}'`,
    )
    return rows.map(parseMapping)
  }

  it("first link wins and counts the conflicting ids", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
      link("a1", "u2", "2026-12-10 11:00:00.000"),
    ])
    expect(await mapping()).toEqual([
      {
        anonymous_id: "a1",
        distinct_id: "u1",
        conflicting_ids: 1,
        conflicting_events: 1,
      },
    ])
  })

  it("creates no link when only one of the two ids is present", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("", "u1", "2026-12-10 10:00:00.000"),
      link("a1", "", "2026-12-10 10:00:00.000"),
    ])
    expect(await count(temp.client, `${db()}.events`)).toBe(2)
    expect(await count(temp.client, `${db()}.identity_links`)).toBe(0)
  })

  it("creates no link for a self-link (anonymous_id equals distinct_id)", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "a1", "2026-12-10 10:00:00.000"),
    ])
    expect(await count(temp.client, `${db()}.events`)).toBe(1)
    expect(await count(temp.client, `${db()}.identity_links`)).toBe(0)
  })

  it("pre-login self-id events resolve to the user once the login link arrives", async () => {
    await reset()
    await insertEvents(temp.client, [
      makeEvent({
        event_id: newEventId(),
        event_name: "pre_login",
        anonymous_id: "a2",
        distinct_id: "a2",
        timestamp: "2026-12-10 09:00:00.000",
      }),
      link("a2", "u2", "2026-12-10 09:05:00.000"),
    ])
    expect(await mapping("a2")).toEqual([
      {
        anonymous_id: "a2",
        distinct_id: "u2",
        conflicting_ids: 0,
        conflicting_events: 0,
      },
    ])
    const rows = await queryRows<{ resolved: string }>(
      temp.client,
      `SELECT coalesce(m.distinct_id, e.distinct_id) AS resolved
       FROM ${db()}.events AS e
       LEFT JOIN ${db()}.identity_mapping AS m
         ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
       WHERE e.event_name = 'pre_login'
       SETTINGS join_use_nulls = 1`,
    )
    expect(rows).toEqual([{ resolved: "u2" }])
  })

  it("an override suppresses one link without deleting anything", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
      link("a1", "u2", "2026-12-10 11:00:00.000"),
    ])
    await temp.client.insert({
      table: "identity_overrides",
      values: [
        { project_id: PROJECT_ID, anonymous_id: "a1", distinct_id: "u1" },
      ],
      format: "JSONEachRow",
    })
    const rows = await mapping()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      distinct_id: "u2",
      conflicting_ids: 0,
      conflicting_events: 0,
    })
    expect(await count(temp.client, `${db()}.identity_links`)).toBe(2)
    expect(await count(temp.client, `${db()}.events`)).toBe(2)
  })

  it("known gap: a duplicate retry of a linking event inflates conflicting_events", async () => {
    await reset()
    const winner = link("a1", "u1", "2026-12-10 10:00:00.000")
    const loser = link("a1", "u2", "2026-12-10 11:00:00.000")
    await insertEvents(temp.client, [winner])
    await insertEvents(temp.client, [loser])
    await insertEvents(temp.client, [loser])
    // Unmerged AggregatingMergeTree: (a1, u2) is two raw rows, so the view's
    // inner GROUP BY is what combines them.
    expect(
      await count(
        temp.client,
        `${db()}.identity_links WHERE anonymous_id = 'a1' AND distinct_id = 'u2'`,
      ),
    ).toBe(2)
    await temp.client.command({ query: `SYSTEM START MERGES ${db()}.events` })
    try {
      await temp.client.command({
        query: `OPTIMIZE TABLE ${db()}.events FINAL`,
      })
      // The events table deduped, but the MV already consumed both inserts.
      expect(await count(temp.client, `${db()}.events`)).toBe(2)
      const rows = await mapping()
      expect(rows[0]).toMatchObject({
        distinct_id: "u1",
        conflicting_ids: 1,
        conflicting_events: 2,
      })
    } finally {
      await temp.client.command({ query: `SYSTEM STOP MERGES ${db()}.events` })
    }
  })

  it("known gap: a late event with an earlier timestamp changes the winner", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
    ])
    expect((await mapping())[0]?.distinct_id).toBe("u1")
    await insertEvents(temp.client, [
      link("a1", "u2", "2026-12-09 09:00:00.000"),
    ])
    expect((await mapping())[0]?.distinct_id).toBe("u2")
  })

  it("known gap: equal first_linked_at has no tie-breaker", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
      link("a1", "u2", "2026-12-10 10:00:00.000"),
    ])
    // No tie-breaker exists: argMin picks whichever row it meets first, which
    // depends on part and row order. Only assert it is one of the two and stable.
    const first = (await mapping())[0]?.distinct_id
    expect(["u1", "u2"]).toContain(first)
    for (let i = 0; i < 3; i++) {
      expect((await mapping())[0]?.distinct_id).toBe(first)
    }
  })

  describe("resolving the distinct id of an event through identity_mapping", () => {
    // Pre-login events send distinct_id = anonymous_id (a self-link, ignored).
    // a1 is later linked to u1; a9 is never linked; u5 has no anonymous_id.
    async function seed(): Promise<void> {
      await reset()
      await insertEvents(temp.client, [
        link("a1", "u1", "2026-12-10 10:00:00.000"),
        makeEvent({
          event_id: newEventId(),
          event_name: "resolve_me",
          anonymous_id: "a1",
          distinct_id: "a1",
          timestamp: "2026-12-10 09:00:00.000",
        }),
        makeEvent({
          event_id: newEventId(),
          event_name: "resolve_me",
          anonymous_id: "a9",
          distinct_id: "a9",
          timestamp: "2026-12-10 12:00:00.000",
        }),
        makeEvent({
          event_id: newEventId(),
          event_name: "resolve_me",
          anonymous_id: "",
          distinct_id: "u5",
          timestamp: "2026-12-10 12:00:00.000",
        }),
      ])
      expect(await count(temp.client, `${db()}.identity_links`)).toBe(1)
    }
    const resolve = (settings: string) =>
      queryRows<{ event_distinct_id: string; resolved: string }>(
        temp.client,
        `SELECT e.distinct_id AS event_distinct_id,
                coalesce(m.distinct_id, e.distinct_id) AS resolved
         FROM ${db()}.events AS e
         LEFT JOIN ${db()}.identity_mapping AS m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.event_name = 'resolve_me'
         ORDER BY event_distinct_id
         SETTINGS ${settings}`,
      )

    it("falls back to the event's own distinct_id with join_use_nulls = 1", async () => {
      await seed()
      expect(await resolve("join_use_nulls = 1")).toEqual([
        { event_distinct_id: "a1", resolved: "u1" },
        { event_distinct_id: "a9", resolved: "a9" },
        { event_distinct_id: "u5", resolved: "u5" },
      ])
    })

    it("known pitfall: without join_use_nulls unlinked user resolves empty string", async () => {
      await seed()
      // Default LEFT JOIN fills unmatched String columns with '', not NULL, so
      // coalesce never falls back. ANY LEFT JOIN behaves the same way.
      expect(await resolve("join_use_nulls = 0")).toEqual([
        { event_distinct_id: "a1", resolved: "u1" },
        { event_distinct_id: "a9", resolved: "" },
        { event_distinct_id: "u5", resolved: "" },
      ])
    })
  })
})
