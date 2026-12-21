import { describe, expect, it } from "vitest"

import { EventInput } from "@baliset/schema"

import { createBatch, EVENT_BYTES, EVENT_COUNT } from "./batch"

describe("createBatch", () => {
  const { events } = createBatch()

  it("holds 100 valid events of 1 KiB each, with distinct ids", () => {
    expect(events).toHaveLength(EVENT_COUNT)
    expect(new Set(events.map((event) => event.event_id)).size).toBe(100)

    for (const event of events) {
      expect(EventInput.safeParse(event).error).toBeUndefined()
      expect(Buffer.byteLength(JSON.stringify(event))).toBe(EVENT_BYTES)
    }
  })

  it("is the same every time", () => {
    expect(createBatch()).toEqual({ events })
  })
})
