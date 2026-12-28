import { describe, expect, it } from "vitest"

import type { PlanProperty, PlanSnapshot } from "./plan"

import { compilePlan } from "./matcher"

function plan(properties: PlanProperty[]): PlanSnapshot {
  return {
    version: 4,
    published_by: "owner",
    published_at: "2026-06-15T12:00:00Z",
    events: [{ name: "a.b", mode: "warn", properties }],
  }
}

describe("compilePlan", () => {
  it.each([
    ["string", "1", 1],
    ["number", 1.2, Infinity],
    ["integer", -2, 1.2],
    ["boolean", false, "false"],
    ["datetime", "2026-06-15T12:00:00Z", "2026-02-30T12:00:00Z"],
  ] as const)("checks %s and arrays without coercion", (type, good, bad) => {
    const match = compilePlan(
      { unplanned_mode: "reject" },
      plan([
        { name: "k", type, required: false },
        { name: "list", type: "array", items: type, required: false },
      ]),
    )
    for (const properties of [{}, { list: [] }, { k: good, list: [good] }]) {
      expect(match("a.b", properties)).toEqual({
        version: 4,
        mode: "warn",
        rules: [],
      })
    }
    for (const properties of [
      { k: bad },
      { list: [good, bad] },
      { list: good },
      { k: null },
    ]) {
      expect(match("a.b", properties).rules).toEqual(["wrong_type"])
    }
  })

  it("matches literal own keys and returns distinct rules in schema order", () => {
    const match = compilePlan(
      { unplanned_mode: "allow" },
      plan([
        { name: "x.y", type: "object", required: true },
        { name: "toString", type: "boolean", required: true },
        { name: "size", type: "enum", values: ["S"], required: true },
        { name: "color", type: "enum", values: ["red"], required: false },
      ]),
    )
    expect(match("a.b", { size: "s", color: 3, x: { y: {} } }).rules).toEqual([
      "missing_required",
      "wrong_type",
      "invalid_enum",
    ])
    expect(match("a.b", { "x.y": {}, size: "S" }).rules).toEqual([
      "missing_required",
    ])
    const valid = { "x.y": {}, toString: true, size: "S", extra: null }
    expect(match("a.b", valid).rules).toEqual([])
    for (const value of [null, [], false]) {
      expect(match("a.b", { ...valid, "x.y": value }).rules).toEqual([
        "wrong_type",
      ])
    }
  })

  it.each(["allow", "reject", "quarantine"] as const)(
    "uses %s for unplanned events",
    (mode) => {
      for (const snapshot of [null, plan([])]) {
        expect(
          compilePlan({ unplanned_mode: mode }, snapshot)("A.b", {}),
        ).toEqual({
          version: null,
          mode,
          rules: mode === "allow" ? [] : ["unplanned_event"],
        })
      }
    },
  )
})
