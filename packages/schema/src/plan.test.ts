import { describe, expect, it } from "vitest"

import {
  ObservedEvent,
  PlannedEvent,
  PlanSnapshot,
  ProjectSettings,
  PropertyType,
  ViolationRollup,
} from "./plan"

const prop = { name: "plan", required: true }
const event = { name: "signed_up", mode: "warn" as const }
const snapshot = {
  version: 1,
  published_at: "2026-12-12T10:00:00Z",
  published_by: "user-1",
  events: [event],
}
const projectId = "0198b3c2-5d4e-7a11-8c3d-2f6a9b1e4d70"

describe("PropertyType", () => {
  it.each(["string", "number", "integer", "boolean", "datetime", "object"])(
    "accepts %s",
    (type) => expect(PropertyType.safeParse({ type }).success).toBe(true),
  )

  it("accepts enum with values and array of scalar", () => {
    expect(
      PropertyType.safeParse({ type: "enum", values: ["a"] }).success,
    ).toBe(true)
    expect(
      PropertyType.safeParse({ type: "array", items: "integer" }).success,
    ).toBe(true)
  })

  it("rejects empty enum values, bad items, unknown type", () => {
    expect(PropertyType.safeParse({ type: "enum", values: [] }).success).toBe(
      false,
    )
    expect(
      PropertyType.safeParse({ type: "array", items: "object" }).success,
    ).toBe(false)
    expect(PropertyType.safeParse({ type: "uuid" }).success).toBe(false)
  })
})

describe("enum values", () => {
  it.each([[[""]], [["a", "a"]]])("rejects %j", (values) => {
    expect(PropertyType.safeParse({ type: "enum", values }).success).toBe(false)
  })

  it("reports Duplicate enum value", () => {
    const r = PropertyType.safeParse({ type: "enum", values: ["a", "a"] })
    expect(r.error?.issues[0]?.message).toBe("Duplicate enum value")
  })
})

describe("PlannedEvent", () => {
  it("defaults properties to []", () => {
    expect(PlannedEvent.parse(event).properties).toEqual([])
  })

  it("requires mode and a 1-200 char name", () => {
    expect(PlannedEvent.safeParse({ name: "x" }).success).toBe(false)
    expect(PlannedEvent.safeParse({ ...event, name: "" }).success).toBe(false)
    expect(
      PlannedEvent.safeParse({ ...event, name: "x".repeat(201) }).success,
    ).toBe(false)
    expect(PlannedEvent.safeParse({ ...event, mode: "allow" }).success).toBe(
      false,
    )
  })

  it("accepts typed properties", () => {
    const result = PlannedEvent.safeParse({
      ...event,
      properties: [
        { ...prop, type: "enum", values: ["free", "pro"] },
        { name: "tags", required: false, type: "array", items: "string" },
      ],
    })
    expect(result.success).toBe(true)
  })

  it("rejects an enum property with empty values", () => {
    const result = PlannedEvent.safeParse({
      ...event,
      properties: [{ ...prop, type: "enum", values: [] }],
    })
    expect(result.success).toBe(false)
  })

  it("rejects duplicate property names with path properties", () => {
    const result = PlannedEvent.safeParse({
      ...event,
      properties: [
        { ...prop, type: "string" },
        { ...prop, type: "number" },
      ],
    })
    expect(result.error?.issues[0]?.path).toEqual(["properties"])
  })
})

describe("PlanSnapshot", () => {
  it("accepts a snapshot with optional note", () => {
    expect(PlanSnapshot.safeParse(snapshot).success).toBe(true)
    expect(PlanSnapshot.safeParse({ ...snapshot, note: "n" }).success).toBe(
      true,
    )
  })

  it.each([0, -1, 1.5])("rejects version %s", (version) => {
    expect(PlanSnapshot.safeParse({ ...snapshot, version }).success).toBe(false)
  })

  it("rejects empty published_by", () => {
    expect(
      PlanSnapshot.safeParse({ ...snapshot, published_by: "" }).success,
    ).toBe(false)
  })

  it("rejects a non-ISO published_at", () => {
    expect(
      PlanSnapshot.safeParse({ ...snapshot, published_at: "yesterday" })
        .success,
    ).toBe(false)
  })

  it("rejects duplicate event names with path events", () => {
    const result = PlanSnapshot.safeParse({
      ...snapshot,
      events: [event, event],
    })
    expect(result.error?.issues[0]?.path).toEqual(["events"])
  })
})

describe("ProjectSettings", () => {
  it("defaults unplanned_mode to allow", () => {
    expect(ProjectSettings.parse({})).toEqual({ unplanned_mode: "allow" })
  })

  it("accepts reject and quarantine, rejects warn", () => {
    expect(
      ProjectSettings.safeParse({ unplanned_mode: "reject" }).success,
    ).toBe(true)
    expect(
      ProjectSettings.safeParse({ unplanned_mode: "quarantine" }).success,
    ).toBe(true)
    expect(ProjectSettings.safeParse({ unplanned_mode: "warn" }).success).toBe(
      false,
    )
  })
})

describe("ViolationRollup", () => {
  const rollup = {
    project_id: projectId,
    day: "2026-12-12",
    event_name: "signed_up",
    plan_version: null,
    rule: "unplanned_event",
    count: 0,
  }

  it("accepts null and positive plan_version", () => {
    expect(ViolationRollup.safeParse(rollup).success).toBe(true)
    expect(
      ViolationRollup.safeParse({ ...rollup, plan_version: 3 }).success,
    ).toBe(true)
  })

  it.each([0, -1, 1.5])("rejects plan_version %s", (plan_version) => {
    expect(ViolationRollup.safeParse({ ...rollup, plan_version }).success).toBe(
      false,
    )
  })

  it("rejects unknown rule, bad day, bad count", () => {
    expect(ViolationRollup.safeParse({ ...rollup, rule: "nope" }).success).toBe(
      false,
    )
    expect(
      ViolationRollup.safeParse({ ...rollup, day: "2026-12-12T00:00:00Z" })
        .success,
    ).toBe(false)
    expect(ViolationRollup.safeParse({ ...rollup, count: -1 }).success).toBe(
      false,
    )
    expect(ViolationRollup.safeParse({ ...rollup, count: 1.5 }).success).toBe(
      false,
    )
  })
})

describe("ObservedEvent", () => {
  const observed = {
    project_id: projectId,
    event_name: "signed_up",
    first_seen: "2026-12-12T10:00:00Z",
    last_seen: "2026-12-12T11:00:00Z",
    properties: { plan: "string", seats: "integer" },
  }

  it("accepts inferred property types", () => {
    expect(ObservedEvent.safeParse(observed).success).toBe(true)
  })

  it("rejects first_seen after last_seen with path last_seen", () => {
    const r = ObservedEvent.safeParse({
      ...observed,
      first_seen: "2026-12-12T12:00:00Z",
    })
    expect(r.error?.issues[0]?.path).toEqual(["last_seen"])
  })

  it.each(["", "x".repeat(201)])("rejects property key %#", (key) => {
    expect(
      ObservedEvent.safeParse({ ...observed, properties: { [key]: "string" } })
        .success,
    ).toBe(false)
  })

  it("rejects an unknown inferred type", () => {
    expect(
      ObservedEvent.safeParse({ ...observed, properties: { plan: "uuid" } })
        .success,
    ).toBe(false)
  })
})
