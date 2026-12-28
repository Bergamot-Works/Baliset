import { describe, expect, it } from "vitest"

import { compilePlan, MAX_EVENT_BYTES, StoredEvent } from "@baliset/schema"

import { checkBatch } from "./check-batch"

const origin = {
  match: compilePlan({ unplanned_mode: "allow" }, null),
  receivedAt: new Date("2026-06-15T12:00:00.000Z"),
  projectId: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c",
  environment: "production",
}

const event = {
  event_id: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
  event_name: "checkout_started",
  timestamp: "2026-06-15T11:00:00.000Z",
  distinct_id: "user_1",
  properties: { plan: "pro" },
  context: { sdk: { name: "curl", version: "0" }, platform: "server" },
}

const check = (input: unknown) => checkBatch([input], origin)
const rejection = (code: string, field?: string) => [
  field ? { index: 0, code, field } : { index: 0, code },
]

/** The event as the batch route's parser delivers it, with raw JSON members. */
const parsed = (
  at: "event" | "properties" | "context" | "sdk" | "os" | "groups" | "deep",
  member: string,
): unknown => {
  const mark = (position: string) => (position === at ? `${member},` : "")
  return JSON.parse(`{
    ${mark("event")}
    "event_id": "${event.event_id}",
    "event_name": "e",
    "timestamp": "${event.timestamp}",
    "distinct_id": "u",
    "properties": { ${mark("properties")} "a": [{ ${mark("deep")} "b": 1 }] },
    "groups": { ${mark("groups")} "company": "acme" },
    "context": {
      ${mark("context")}
      "sdk": { ${mark("sdk")} "name": "curl", "version": "0" },
      "os": { ${mark("os")} "name": "ios", "version": "18" },
      "platform": "server"
    }
  }`)
}

describe("checkBatch", () => {
  it("adds the server fields to an accepted event", () => {
    const { events, indexes, rejected } = check(event)
    expect(events).toEqual([
      {
        ...event,
        project_id: origin.projectId,
        environment: "production",
        received_at: "2026-06-15T12:00:00.000Z",
        plan_version: null,
      },
    ])
    expect(StoredEvent.safeParse(events[0]).success).toBe(true)
    expect(indexes).toEqual([0])
    expect(rejected).toEqual([])
  })

  it("keeps the original indexes in a mixed batch", () => {
    const second = { ...event, event_name: "second" }
    const { events, indexes, rejected } = checkBatch(
      [null, event, { ...event, distinct_id: "" }, second],
      origin,
    )
    expect(events.map((stored) => stored.event_name)).toEqual([
      "checkout_started",
      "second",
    ])
    expect(indexes).toEqual([1, 3])
    expect(rejected).toEqual([
      { index: 0, code: "invalid_event" },
      { index: 2, code: "invalid_event", field: "distinct_id" },
    ])
  })

  it.each([
    [{ timestamp: "yesterday" }, "timestamp"],
    [{ context: { ...event.context, extra: 1 } }, "context"],
    [{ properties: { a: { b: { c: { d: { e: {} } } } } } }, "properties"],
    [{ secret_client_key: "secret" }, undefined],
  ])("rejects %j, naming only a schema field", (change, field) => {
    expect(check({ ...event, ...change }).rejected).toEqual(
      rejection("invalid_event", field),
    )
  })

  it("reports an event over the size limit", () => {
    const big = { ...event, properties: { a: "x".repeat(MAX_EVENT_BYTES) } }
    expect(check(big).rejected).toEqual(rejection("event_too_large"))
  })

  it.each([
    "2025-06-15T12:00:00.000Z",
    "2026-06-16T12:00:00.000Z",
    "2026-06-15T12:00:00.000Z",
  ])("accepts the timestamp %s inside the window", (timestamp) => {
    expect(check({ ...event, timestamp }).indexes).toEqual([0])
  })

  it.each(["2025-06-15T11:59:59.999Z", "2026-06-16T12:00:00.001Z"])(
    "rejects the timestamp %s outside the window",
    (timestamp) => {
      expect(check({ ...event, timestamp }).rejected).toEqual(
        rejection("timestamp_out_of_range", "timestamp"),
      )
    },
  )

  it.each(["9007199254740991", "-9007199254740991", "1.5", "1e-400"])(
    "accepts the number %s",
    (number) => {
      const properties = JSON.parse(`{ "a": [{ "n": ${number} }] }`)
      expect(check({ ...event, properties }).indexes).toEqual([0])
    },
  )

  it.each(["9007199254740992", "-9007199254740992", "1e300", "-1e400"])(
    "rejects the number %s wherever values are free",
    (number) => {
      const bag = JSON.parse(`{ "a": [{ "n": ${number} }] }`)
      for (const field of ["properties", "user_properties", "context"]) {
        expect(check({ ...event, [field]: bag }).rejected).toEqual(
          rejection("unsafe_number", field),
        )
      }
    },
  )

  it("walks a deeply nested value without overflowing the stack", () => {
    const depth = 100_000
    const context = JSON.parse("[".repeat(depth) + "]".repeat(depth))
    expect(check({ ...event, context }).rejected).toEqual(
      rejection("invalid_event", "context"),
    )
  })

  it.each(["%2E", "a%2eb"])(
    "rejects the property key %s at any depth",
    (key) => {
      for (const field of ["properties", "user_properties"]) {
        for (const bag of [{ [key]: 1 }, { a: [{ [key]: 1 }] }]) {
          expect(check({ ...event, [field]: bag }).rejected).toEqual(
            rejection("invalid_event", field),
          )
        }
      }
    },
  )

  it("allows %2E in values and group keys", () => {
    const input = {
      ...event,
      properties: { url: "a%2Eb" },
      groups: { "a%2E": "x" },
    }
    expect(check(input).indexes).toEqual([0])
  })

  it.each([
    [{ event_name: "a\ud800" }, "event_name"],
    [{ distinct_id: "\udc00a" }, "distinct_id"],
    [{ properties: { a: ["\ud800"] } }, "properties"],
    [{ user_properties: { a: { "\udfff": 1 } } }, "user_properties"],
    [{ groups: { "\ud800": "x" } }, "groups"],
    [
      {
        context: { ...event.context, sdk: { name: "\ud800", version: "0" } },
      },
      "context",
    ],
  ])("rejects an unpaired surrogate in %j", (change, field) => {
    expect(check({ ...event, ...change }).rejected).toEqual(
      rejection("invalid_event", field),
    )
  })

  it("accepts paired surrogates", () => {
    const input = { ...event, properties: { "\ud83d\ude00": "\ud83d\ude00" } }
    expect(check(input).indexes).toEqual([0])
  })

  const positions = [
    ["event", undefined],
    ["properties", "properties"],
    ["deep", "properties"],
    ["groups", "groups"],
    ["context", "context"],
    ["sdk", "context"],
    ["os", "context"],
  ] as const

  it("accepts the poisoned-key fixture without a poisoned key", () => {
    expect(check(parsed("event", `"session_id": "s"`)).indexes).toEqual([0])
  })

  describe.each(['"__proto__": "x"', '"constructor": { "prototype": "x" }'])(
    "the member %s",
    (member) => {
      it.each(positions)("rejects the event at %s level", (at, field) => {
        const result = checkBatch([parsed(at, member), event], origin)
        expect(result.rejected).toEqual(rejection("invalid_event", field))
        expect(result.indexes).toEqual([1])
      })
    },
  )
})
