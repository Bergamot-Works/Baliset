import type { EventInput } from "@baliset/schema"

export const EVENT_COUNT = 100
export const EVENT_BYTES = 1024

/** The fixed request body: valid events, padded to exactly `EVENT_BYTES` each. */
export function createBatch() {
  return { events: Array.from({ length: EVENT_COUNT }, (_, i) => event(i)) }
}

function event(index: number): EventInput {
  const suffix = String(index).padStart(12, "0")
  const properties: Record<string, boolean | number | string> = {
    amount: 1999 + index,
    currency: "EUR",
    is_returning: index % 2 === 0,
    padding: "",
    path: `/products/${suffix}`,
    plan: "team",
    position: index,
    referrer: "https://example.com/pricing",
    title: "Example product page",
  }
  const event: EventInput = {
    anonymous_id: `anonymous-${suffix}`,
    context: {
      app_version: "1.4.2",
      locale: "pt-BR",
      os: { name: "macOS", version: "26.0" },
      platform: "web",
      sdk: { name: "baliset-web", version: "0.1.0" },
    },
    distinct_id: `user-${suffix}`,
    event_id: `01980000-0000-7000-8000-${suffix}`,
    event_name: "product_viewed",
    groups: { company: `company-${index % 10}` },
    properties,
    session_id: `session-${suffix}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    user_properties: { country: "PT", role: "admin" },
  }

  properties.padding = "x".repeat(
    EVENT_BYTES - Buffer.byteLength(JSON.stringify(event)),
  )

  return event
}
