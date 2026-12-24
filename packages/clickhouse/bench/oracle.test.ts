import { describe, expect, it } from "vitest"

import type { LinkRow } from "./generator"
import type { QuerySpec } from "./queries"

import { makeEvent } from "../src/test-utils"
import { type OracleData, oracleResult } from "./oracle"

const P = "00000000-0000-4000-8000-000000000001"

function ev(
  id: number,
  distinct: string,
  name: string,
  timestamp: string,
  extra: Partial<Parameters<typeof makeEvent>[0]> = {},
) {
  return makeEvent({
    event_id: `00000000-0000-7000-8000-${String(id).padStart(12, "0")}`,
    distinct_id: distinct,
    event_name: name,
    timestamp,
    ...extra,
  })
}

const base: QuerySpec = {
  id: "t",
  kind: "funnel",
  project: P,
  environment: "production",
  steps: ["a", "b", "c"],
  windowDays: 1,
  retentionDays: 3,
  identity: false,
}

describe("oracle on a hand-built fixture", () => {
  const data: OracleData = {
    events: [
      // u1 completes a, b, c inside the window.
      ev(1, "u1", "a", "2026-12-01 10:00:00.000"),
      ev(2, "u1", "b", "2026-12-01 10:05:00.000"),
      ev(3, "u1", "c", "2026-12-01 11:00:00.000"),
      // u2 reaches b only (c is outside the 1 day window).
      ev(4, "u2", "a", "2026-12-01 10:00:00.000"),
      ev(5, "u2", "b", "2026-12-01 12:00:00.000"),
      ev(6, "u2", "c", "2026-12-03 12:00:00.000"),
      // u3 does b before a, so only step 1 counts.
      ev(7, "u3", "b", "2026-12-01 09:00:00.000"),
      ev(8, "u3", "a", "2026-12-01 10:00:00.000"),
      // Another environment and another project are out of scope.
      ev(9, "u4", "a", "2026-12-01 10:00:00.000", { environment: "staging" }),
      ev(10, "u5", "a", "2026-12-01 10:00:00.000", {
        project_id: "00000000-0000-4000-8000-000000000002",
      }),
      // Anonymous a2 later becomes u6: a at anon, b and c as the user.
      ev(11, "a2", "a", "2026-12-02 10:00:00.000", { anonymous_id: "a2" }),
      ev(12, "u6", "b", "2026-12-02 10:10:00.000"),
      ev(13, "u6", "c", "2026-12-02 10:20:00.000"),
    ],
    links: [
      {
        project_id: P,
        environment: "production",
        anonymous_id: "a2",
        distinct_id: "u6",
        first_linked_at: "2026-12-02 10:05:00.000",
      } satisfies LinkRow,
    ],
  }

  it("computes the funnel by hand", () => {
    // Users reaching step 1: u1, u2, u3, a2 = 4; step 2: u1, u2, u6?...
    // without identity a2 and u6 are separate: a2 reaches 1, u6 starts at b.
    expect(oracleResult(data, base)).toEqual([4, 2, 1])
  })

  it("resolves anonymous ids to the user with identity", () => {
    // a2 -> u6 joins the user: u6 now reaches all three steps.
    expect(oracleResult(data, { ...base, identity: true })).toEqual([4, 3, 2])
  })

  it("ignores the environment filter when it is null", () => {
    expect(oracleResult(data, { ...base, environment: null })).toEqual([
      5, 2, 1,
    ])
  })

  it("computes retention by hand", () => {
    const events = [
      ev(1, "u1", "x", "2026-12-01 10:00:00.000"),
      ev(2, "u1", "x", "2026-12-02 10:00:00.000"),
      ev(3, "u1", "x", "2026-12-04 10:00:00.000"),
      ev(4, "u2", "x", "2026-12-01 23:59:59.000"),
      ev(5, "u3", "x", "2026-12-02 00:00:01.000"),
      ev(6, "u3", "x", "2026-12-03 00:00:01.000"),
    ]
    expect(
      oracleResult({ events, links: [] }, { ...base, kind: "retention" }),
    ).toEqual([
      { cohort: "2026-12-01", retained: [2, 1, 0, 1] },
      { cohort: "2026-12-02", retained: [1, 1, 0, 0] },
    ])
  })

  it("resolves equal link timestamps to the smaller distinct_id", () => {
    const at = "2026-12-05 10:00:00.000"
    const tied = (distinct_id: string): LinkRow => ({
      project_id: P,
      environment: "production",
      anonymous_id: "a3",
      distinct_id,
      first_linked_at: at,
    })
    const events = [
      ev(1, "a3", "a", "2026-12-05 09:00:00.000", { anonymous_id: "a3" }),
      ev(2, "u7", "b", "2026-12-05 10:10:00.000"),
    ]
    for (const links of [
      [tied("u8"), tied("u7")],
      [tied("u7"), tied("u8")],
    ]) {
      expect(
        oracleResult({ events, links }, { ...base, identity: true }),
      ).toEqual([1, 1, 0])
    }
  })

  it("does not resolve through a link of another environment", () => {
    const links = data.links.map((l) => ({ ...l, environment: "staging" }))

    expect(
      oracleResult({ ...data, links }, { ...base, identity: true }),
    ).toEqual([4, 2, 1])
  })

  it("does not confuse an environment and an id that hold a separator", () => {
    const events = data.events.map((e) =>
      e.distinct_id === "a2" ? { ...e, environment: "qa|blue" } : e,
    )
    const links = data.links.map((l) => ({
      ...l,
      environment: "qa",
      anonymous_id: "blue|a2",
    }))

    expect(
      oracleResult(
        { events, links },
        { ...base, environment: "qa|blue", identity: true },
      ),
    ).toEqual([1, 0, 0])
  })

  it("counts events by name", () => {
    expect(oracleResult(data, { ...base, kind: "trend" }).slice(0, 2)).toEqual([
      { event_name: "a", events: 4 },
      { event_name: "b", events: 4 },
    ])
  })
})
