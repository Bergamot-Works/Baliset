import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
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
}

// Raw JSON row: ClickHouse may serialise 64-bit integers as strings or numbers
// depending on output settings, so convert explicitly.
interface RawMapping {
  anonymous_id: string
  distinct_id: string
  conflicting_ids: string | number
}

function parseMapping(row: RawMapping): Mapping {
  return {
    anonymous_id: row.anonymous_id,
    distinct_id: row.distinct_id,
    conflicting_ids: Number(row.conflicting_ids),
  }
}

describe.skipIf(!adminUrl)("identity links and mapping view", () => {
  let temp: TempDatabase
  const db = () => temp.database

  beforeAll(async () => {
    temp = await withTempDatabase()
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
      `SELECT anonymous_id, distinct_id, conflicting_ids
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
      },
    ])
    const rows = await queryRows<{ resolved: string }>(
      temp.client,
      `SELECT coalesce(m.distinct_id, e.distinct_id) AS resolved
       FROM ${db()}.events AS e
       LEFT JOIN ${db()}.identity_mapping AS m
         ON e.project_id = m.project_id AND e.environment = m.environment
         AND e.anonymous_id = m.anonymous_id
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
        {
          project_id: PROJECT_ID,
          environment: "production",
          anonymous_id: "a1",
          distinct_id: "u1",
        },
      ],
      format: "JSONEachRow",
    })
    const rows = await mapping()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      distinct_id: "u2",
      conflicting_ids: 0,
    })
    expect(await count(temp.client, `${db()}.identity_links`)).toBe(2)
    expect(await count(temp.client, `${db()}.events`)).toBe(2)
  })

  it("keeps the links and overrides of one environment out of another", async () => {
    await reset()
    // The staging link is the earlier one, so it would win if they were shared.
    await insertEvents(temp.client, [
      makeEvent({
        ...link("a1", "intruder", "2026-12-10 09:00:00.000"),
        environment: "staging",
      }),
      link("a1", "u1", "2026-12-10 10:00:00.000"),
    ])
    const winners = () =>
      queryRows<{ environment: string; distinct_id: string }>(
        temp.client,
        `SELECT environment, distinct_id FROM ${db()}.identity_mapping
         ORDER BY environment`,
      )

    expect(await winners()).toEqual([
      { environment: "production", distinct_id: "u1" },
      { environment: "staging", distinct_id: "intruder" },
    ])

    await temp.client.insert({
      table: "identity_overrides",
      values: [
        {
          project_id: PROJECT_ID,
          environment: "staging",
          anonymous_id: "a1",
          distinct_id: "u1",
        },
      ],
      format: "JSONEachRow",
    })

    expect(await winners()).toHaveLength(2)
  })

  // Merges are stopped for the suite; OPTIMIZE needs them running.
  async function mergeAll(): Promise<void> {
    for (const t of ["events", "identity_links"]) {
      await temp.client.command({ query: `SYSTEM START MERGES ${db()}.${t}` })
      try {
        await temp.client.command({
          query: `OPTIMIZE TABLE ${db()}.${t} FINAL`,
        })
      } finally {
        await temp.client.command({ query: `SYSTEM STOP MERGES ${db()}.${t}` })
      }
    }
  }

  function permutations<T>(items: T[]): T[][] {
    if (items.length <= 1) return [items]
    return items.flatMap((item, i) =>
      permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(
        (rest) => [item, ...rest],
      ),
    )
  }

  it("stores no event counter in the link table or the view", async () => {
    const columns = await queryRows<{ table: string; name: string }>(
      temp.client,
      `SELECT table, name FROM system.columns
       WHERE database = '${db()}'
         AND table IN ('identity_links', 'identity_mapping')
       ORDER BY table, position`,
    )
    expect(columns).toEqual([
      { table: "identity_links", name: "project_id" },
      { table: "identity_links", name: "environment" },
      { table: "identity_links", name: "anonymous_id" },
      { table: "identity_links", name: "distinct_id" },
      { table: "identity_links", name: "first_linked_at" },
      { table: "identity_mapping", name: "project_id" },
      { table: "identity_mapping", name: "environment" },
      { table: "identity_mapping", name: "anonymous_id" },
      { table: "identity_mapping", name: "distinct_id" },
      { table: "identity_mapping", name: "conflicting_ids" },
    ])
  })

  it("duplicate retries of a non-winning link change neither the winner nor conflicting_ids", async () => {
    await reset()
    const winner = link("a1", "u1", "2026-12-10 10:00:00.000")
    const loser = link("a1", "u2", "2026-12-10 11:00:00.000")
    await insertEvents(temp.client, [winner])
    await insertEvents(temp.client, [loser])
    await insertEvents(temp.client, [loser])
    await insertEvents(temp.client, [loser])
    // Unmerged AggregatingMergeTree: (a1, u2) is three raw rows, so the view's
    // inner GROUP BY is what combines them.
    expect(
      await count(
        temp.client,
        `${db()}.identity_links WHERE anonymous_id = 'a1' AND distinct_id = 'u2'`,
      ),
    ).toBe(3)
    const expected = [
      { anonymous_id: "a1", distinct_id: "u1", conflicting_ids: 1 },
    ]
    expect(await mapping()).toEqual(expected)
    await mergeAll()
    expect(await count(temp.client, `${db()}.events`)).toBe(2)
    expect(await count(temp.client, `${db()}.identity_links`)).toBe(2)
    expect(await mapping()).toEqual(expected)
  })

  it("a late link with an earlier timestamp takes over, whatever the insert order", async () => {
    await reset()
    await insertEvents(temp.client, [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
    ])
    expect((await mapping())[0]?.distinct_id).toBe("u1")
    await insertEvents(temp.client, [
      link("a1", "u2", "2026-12-09 09:00:00.000"),
    ])
    expect(await mapping()).toEqual([
      { anonymous_id: "a1", distinct_id: "u2", conflicting_ids: 1 },
    ])

    const links = [
      link("a1", "u1", "2026-12-10 10:00:00.000"),
      link("a1", "u2", "2026-12-09 09:00:00.000"),
      link("a1", "u3", "2026-12-10 11:00:00.000"),
    ]
    const expected = [
      { anonymous_id: "a1", distinct_id: "u2", conflicting_ids: 2 },
    ]
    const orders = permutations(links)
    expect(orders).toHaveLength(6)
    for (const order of orders) {
      await reset()
      // One insert per event: each link lands in its own unmerged part.
      for (const event of order) await insertEvents(temp.client, [event])
      expect(await mapping()).toEqual(expected)
      await mergeAll()
      expect(await mapping()).toEqual(expected)
    }
  })

  it("equal timestamps resolve to the smaller distinct_id in every insert order", async () => {
    const at = "2026-12-10 10:00:00.000"
    const expected = [
      { anonymous_id: "a1", distinct_id: "u1", conflicting_ids: 1 },
    ]
    for (const order of [
      ["u1", "u2"],
      ["u2", "u1"],
    ]) {
      await reset()
      for (const distinct of order) {
        await insertEvents(temp.client, [link("a1", distinct, at)])
      }
      for (let i = 0; i < 3; i++) expect(await mapping()).toEqual(expected)
      await mergeAll()
      for (let i = 0; i < 3; i++) expect(await mapping()).toEqual(expected)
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
           ON e.project_id = m.project_id AND e.environment = m.environment
         AND e.anonymous_id = m.anonymous_id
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
