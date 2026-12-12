import { describe, expect, it } from "vitest"

import { EventInput, MAX_EVENT_BYTES, StoredEvent } from "./envelope"

const valid = {
  event_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
  event_name: "checkout_started",
  timestamp: "2026-12-12T10:00:00.000Z",
  distinct_id: "user_1",
  properties: { plan: "pro" },
  context: { sdk: { name: "web", version: "1.0.0" }, platform: "web" },
}

const stored = {
  ...valid,
  project_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c",
  received_at: "2026-12-12T10:00:01.000Z",
  plan_version: 1,
}

const nested = (depth: number): unknown =>
  depth === 0 ? 1 : { a: nested(depth - 1) }

describe("EventInput", () => {
  it("parses a valid event", () => {
    expect(EventInput.safeParse(valid).success).toBe(true)
  })

  it("accepts all optional fields", () => {
    const full = {
      ...valid,
      anonymous_id: "anon",
      session_id: "s1",
      user_properties: { tier: "gold" },
      groups: { company: "acme" },
      context: {
        ...valid.context,
        app_version: "2.0",
        os: { name: "ios", version: "18" },
        locale: "en-US",
      },
    }
    expect(EventInput.safeParse(full).success).toBe(true)
  })

  it("rejects a non-v7 UUID", () => {
    const v4 = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b"
    expect(EventInput.safeParse({ ...valid, event_id: v4 }).success).toBe(false)
  })

  it.each(["", "x".repeat(201)])("rejects event_name %#", (event_name) => {
    expect(EventInput.safeParse({ ...valid, event_name }).success).toBe(false)
  })

  it("rejects project_id", () => {
    const r = EventInput.safeParse({ ...valid, project_id: stored.project_id })
    expect(r.success).toBe(false)
  })

  it("rejects an unknown platform", () => {
    const context = { ...valid.context, platform: "tv" }
    expect(EventInput.safeParse({ ...valid, context }).success).toBe(false)
  })

  it("rejects missing context.sdk", () => {
    const context = { platform: "web" }
    expect(EventInput.safeParse({ ...valid, context }).success).toBe(false)
  })

  it("rejects 101 property keys", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`k${i}`, i]),
    )
    const r = EventInput.safeParse({ ...valid, properties })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path[0]).toBe("properties")
  })

  it("rejects 101 group keys", () => {
    const groups = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`g${i}`, "x"]),
    )
    expect(EventInput.safeParse({ ...valid, groups }).success).toBe(false)
  })

  it("allows depth 5 and rejects depth 6", () => {
    const ok = EventInput.safeParse({ ...valid, properties: nested(5) })
    expect(ok.success).toBe(true)
    const r = EventInput.safeParse({ ...valid, properties: nested(6) })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path[0]).toBe("properties")
  })

  it("counts arrays toward depth", () => {
    const properties = { a: [[[[[[1]]]]]] }
    expect(EventInput.safeParse({ ...valid, properties }).success).toBe(false)
  })

  it("rejects an event over MAX_EVENT_BYTES", () => {
    const properties = { blob: "x".repeat(MAX_EVENT_BYTES) }
    expect(EventInput.safeParse({ ...valid, properties }).success).toBe(false)
  })
})

describe("StoredEvent", () => {
  it("parses a stored event", () => {
    expect(StoredEvent.safeParse(stored).success).toBe(true)
  })

  it("accepts null plan_version", () => {
    expect(
      StoredEvent.safeParse({ ...stored, plan_version: null }).success,
    ).toBe(true)
  })

  it.each([0, -1, 1.5])("rejects plan_version %s", (plan_version) => {
    expect(StoredEvent.safeParse({ ...stored, plan_version }).success).toBe(
      false,
    )
  })

  it.each(["project_id", "received_at", "plan_version"])(
    "requires %s",
    (key) => {
      const rest: Record<string, unknown> = { ...stored }
      delete rest[key]
      expect(StoredEvent.safeParse(rest).success).toBe(false)
    },
  )

  it("rejects a non-UUID project_id", () => {
    expect(
      StoredEvent.safeParse({ ...stored, project_id: "nope" }).success,
    ).toBe(false)
  })

  it("rejects unknown keys", () => {
    expect(StoredEvent.safeParse({ ...stored, extra: 1 }).success).toBe(false)
  })
})
