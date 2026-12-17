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

describe.skipIf(!adminUrl)("identity links and mapping view", () => {
  let temp: TempDatabase
  const db = () => temp.database

  beforeAll(async () => {
    temp = await withTempDatabase()
    await applyMigrations(temp.client)
    await temp.client.command({ query: `SYSTEM STOP MERGES ${db()}.events` })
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
    const rows = await queryRows<Mapping>(
      temp.client,
      `SELECT anonymous_id, distinct_id, conflicting_ids, conflicting_events
       FROM ${db()}.identity_mapping WHERE anonymous_id = '${anonymous_id}'`,
    )
    // count() - 1 style columns may arrive as strings or numbers by type.
    return rows.map((r) => ({
      ...r,
      conflicting_ids: Number(r.conflicting_ids),
      conflicting_events: Number(r.conflicting_events),
    }))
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
    await temp.client.command({ query: `SYSTEM START MERGES ${db()}.events` })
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
    await temp.client.command({ query: `SYSTEM STOP MERGES ${db()}.events` })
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

  it("resolves coalesce(mapping.distinct_id, events.distinct_id) in a join", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
      makeEvent({
        event_id: newEventId(),
        event_name: "anon_view",
        anonymous_id: "a1",
        distinct_id: "a1",
        timestamp: "2026-12-10 12:00:00.000",
      }),
      makeEvent({
        event_id: newEventId(),
        event_name: "anon_view",
        anonymous_id: "a9",
        distinct_id: "a9",
        timestamp: "2026-12-10 12:00:00.000",
      }),
    ])
    const query = (joinSql: string) =>
      queryRows<{ anonymous_id: string; resolved: string }>(
        temp.client,
        `SELECT e.anonymous_id AS anonymous_id,
                coalesce(m.distinct_id, e.distinct_id) AS resolved
         FROM ${db()}.events AS e
         ${joinSql} ${db()}.identity_mapping AS m
           ON e.project_id = m.project_id AND e.anonymous_id = m.anonymous_id
         WHERE e.event_name = 'anon_view'
         ORDER BY anonymous_id`,
      )
    const expected = [
      { anonymous_id: "a1", resolved: "u1" },
      { anonymous_id: "a9", resolved: "a9" },
    ]
    expect(await query("LEFT JOIN")).toEqual(expected)
    expect(await query("ANY LEFT JOIN")).toEqual(expected)
  })
})
