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
  environment: "production",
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

  it("rejects environment", () => {
    const r = EventInput.safeParse({ ...valid, environment: "production" })
    expect(r.success).toBe(false)
  })

  it.each([
    "2026-12-12T10:00:00Z",
    "2026-12-12T10:00:00.1Z",
    "2026-12-12T10:00:00.123456Z",
  ])("rejects timestamp %s that is not millisecond precision", (timestamp) => {
    expect(EventInput.safeParse({ ...valid, timestamp }).success).toBe(false)
  })

  it("rejects received_at without millisecond precision", () => {
    expect(
      StoredEvent.safeParse({ ...stored, received_at: "2026-12-12T10:00:01Z" })
        .success,
    ).toBe(false)
  })

  it.each([
    ["properties", '{"__proto__":{"a":1},"x":1}'],
    ["user_properties", '{"n":{"__proto__":2}}'],
  ])('rejects a "__proto__" key in %s', (field, json) => {
    const r = EventInput.safeParse({ ...valid, [field]: JSON.parse(json) })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path).toEqual([field])
  })

  it('rejects a "__proto__" key in groups', () => {
    const r = EventInput.safeParse({
      ...valid,
      groups: JSON.parse('{"__proto__":"x","a":"b"}'),
    })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path).toEqual(["groups"])
  })

  it.each([
    ["properties", '{"constructor":{"prototype":{}}}'],
    ["user_properties", '{"a":[{"constructor":{"prototype":1}}]}'],
  ])('rejects "constructor.prototype" in %s', (field, json) => {
    const r = EventInput.safeParse({ ...valid, [field]: JSON.parse(json) })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path).toEqual([field])
  })

  it.each([
    '{"constructor":"Acme"}',
    '{"constructor":null}',
    '{"constructor":{"name":"Acme"}}',
    '{"prototype":"v2"}',
  ])("accepts %s as properties", (json) => {
    const properties = JSON.parse(json)
    expect(EventInput.safeParse({ ...valid, properties }).success).toBe(true)
  })

  it("rejects 200000 top-level property keys before parsing them", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 200_000 }, (_, i) => [`k${i}`, 1]),
    )
    const r = EventInput.safeParse({ ...valid, properties })
    expect(r.error?.issues[0]?.message).toBe("At most 100 keys")
    expect(r.error?.issues[0]?.path).toEqual(["properties"])
  })

  it.each(["en", "pt-BR", "zh-Hant-TW"])("accepts locale %s", (locale) => {
    const context = { ...valid.context, locale }
    expect(EventInput.safeParse({ ...valid, context }).success).toBe(true)
  })

  it.each(["not a locale", "e", "x".repeat(300)])(
    "rejects locale %#",
    (locale) => {
      const context = { ...valid.context, locale }
      expect(EventInput.safeParse({ ...valid, context }).success).toBe(false)
    },
  )

  it("rejects over-long app_version, sdk name and group id", () => {
    const long = "x".repeat(201)
    const ctx = (c: object) => ({ ...valid.context, ...c })
    for (const bad of [
      { ...valid, context: ctx({ app_version: long }) },
      { ...valid, context: ctx({ sdk: { name: long, version: "1" } }) },
      { ...valid, groups: { account: long } },
    ])
      expect(EventInput.safeParse(bad).success).toBe(false)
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

  it("counts arrays toward depth: 5 accepted, 6 rejected", () => {
    const ok = { a: [[[[1]]]] }
    const bad = { a: [[[[[1]]]]] }
    expect(EventInput.safeParse({ ...valid, properties: ok }).success).toBe(
      true,
    )
    expect(EventInput.safeParse({ ...valid, properties: bad }).success).toBe(
      false,
    )
  })

  it.each([10_000, 100_000])("rejects depth %s without throwing", (n) => {
    let obj: unknown = 1
    let arr: unknown = 1
    for (let i = 0; i < n; i++) {
      obj = { a: obj }
      arr = [arr]
    }
    for (const properties of [obj, { a: arr }]) {
      const r = EventInput.safeParse({ ...valid, properties })
      expect(r.success).toBe(false)
    }
  })

  it("rejects a 200k-element array without throwing", () => {
    const properties = { a: new Array(200_000).fill(0) }
    expect(EventInput.safeParse({ ...valid, properties }).success).toBe(false)
  })

  it("accepts exactly 100 property keys and a 200-char event_name", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`k${i}`, i]),
    )
    const event_name = "x".repeat(200)
    expect(
      EventInput.safeParse({ ...valid, properties, event_name }).success,
    ).toBe(true)
  })

  it("accepts exactly MAX_EVENT_BYTES as input and stored, rejects +1", () => {
    const at = (extra: number) => {
      const probe = { ...valid, properties: { blob: "" } }
      const base = JSON.stringify(probe).length
      return {
        ...valid,
        properties: { blob: "x".repeat(MAX_EVENT_BYTES - base + extra) },
      }
    }
    const exact = at(0)
    expect(JSON.stringify(exact).length).toBe(MAX_EVENT_BYTES)
    expect(EventInput.safeParse(exact).success).toBe(true)
    const row = {
      ...exact,
      project_id: stored.project_id,
      received_at: stored.received_at,
      plan_version: 1,
      environment: stored.environment,
    }
    expect(StoredEvent.safeParse(row).success).toBe(true)
    expect(JSON.stringify(at(1)).length).toBe(MAX_EVENT_BYTES + 1)
    expect(EventInput.safeParse(at(1)).success).toBe(false)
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

  it.each(["project_id", "received_at", "plan_version", "environment"])(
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

  it("accepts a 200-character environment", () => {
    expect(
      StoredEvent.safeParse({ ...stored, environment: "x".repeat(200) })
        .success,
    ).toBe(true)
  })

  it.each(["", "x".repeat(201)])("rejects environment %#", (environment) => {
    expect(StoredEvent.safeParse({ ...stored, environment }).success).toBe(
      false,
    )
  })

  it("rejects unknown keys", () => {
    expect(StoredEvent.safeParse({ ...stored, extra: 1 }).success).toBe(false)
  })
})
