import { EventInput, type StoredEvent } from "@baliset/schema"

export type RejectionCode =
  | "event_too_large"
  | "invalid_event"
  | "timestamp_out_of_range"
  | "unsafe_number"
  // Only the writer can tell: ClickHouse refused the event.
  | "unstorable_event"

export interface Rejection {
  /** The position of the event in the batch. */
  index: number
  code: RejectionCode
  /** A top-level envelope field of our schema, never anything a client sent. */
  field?: string
}

export interface CheckedBatch {
  events: StoredEvent[]
  /** `indexes[i]` is the position of `events[i]` in the batch. */
  indexes: number[]
  rejected: Rejection[]
}

const HOUR_MS = 3_600_000
const MAX_AGE_MS = 365 * 24 * HOUR_MS
const MAX_AHEAD_MS = 24 * HOUR_MS

// With the u flag a surrogate pair is one code point, so only lone ones match.
const LONE_SURROGATE = /\p{Surrogate}/u
// The writer stores a dot in a key as %2E, so such a key would read back dotted.
const ESCAPED_DOT = /%2e/i

// Iterative: what a client sends may be nested arbitrarily deeply.
function some(
  root: unknown,
  matches: (value: unknown, key: string) => boolean,
): boolean {
  const stack: [string, unknown][] = [["", root]]
  for (let item = stack.pop(); item; item = stack.pop()) {
    const [key, value] = item
    if (matches(value, key)) return true
    if (typeof value === "object" && value !== null)
      for (const entry of Object.entries(value)) stack.push(entry)
  }
  return false
}

// Also true for Infinity, which is how the JSON parser reads 1e400.
const isUnsafeNumber = (value: unknown) =>
  typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER

const hasLoneSurrogate = (value: unknown, key: string) =>
  LONE_SURROGATE.test(key) ||
  (typeof value === "string" && LONE_SURROGATE.test(value))

const hasEscapedDot = (_value: unknown, key: string) => ESCAPED_DOT.test(key)

function checkEvent(
  input: unknown,
  receivedAt: number,
): EventInput | Omit<Rejection, "index"> {
  // Before the schema, which would call a number in `context` only invalid.
  const bags = Object(input) as Record<string, unknown>
  for (const field of ["properties", "user_properties", "context"]) {
    if (some(bags[field], isUnsafeNumber))
      return { code: "unsafe_number", field }
  }

  const result = EventInput.safeParse(input)
  if (!result.success) {
    const issue = result.error.issues[0]
    // The size limit is the only rule on the event as a whole with its own message.
    if (issue?.code === "custom" && issue.path.length === 0)
      return { code: "event_too_large" }
    const field = issue?.path[0]
    return typeof field === "string" && Object.hasOwn(EventInput.shape, field)
      ? { code: "invalid_event", field }
      : { code: "invalid_event" }
  }

  const event = result.data
  for (const [field, value] of Object.entries(event)) {
    if (some(value, hasLoneSurrogate)) return { code: "invalid_event", field }
  }
  for (const field of ["properties", "user_properties"] as const) {
    if (some(event[field], hasEscapedDot))
      return { code: "invalid_event", field }
  }

  const age = receivedAt - Date.parse(event.timestamp)
  if (age > MAX_AGE_MS || age < -MAX_AHEAD_MS)
    return { code: "timestamp_out_of_range", field: "timestamp" }

  return event
}

/** Splits a batch into the events to store and the rejected ones. No I/O. */
export function checkBatch(
  inputs: readonly unknown[],
  {
    receivedAt,
    projectId,
    environment,
  }: { receivedAt: Date; projectId: string; environment: string },
): CheckedBatch {
  const batch: CheckedBatch = { events: [], indexes: [], rejected: [] }
  const received_at = receivedAt.toISOString()
  inputs.forEach((input, index) => {
    const checked = checkEvent(input, receivedAt.getTime())
    if ("code" in checked) {
      batch.rejected.push({ index, ...checked })
      return
    }
    batch.events.push({
      ...checked,
      project_id: projectId,
      environment,
      received_at,
      plan_version: null,
    })
    batch.indexes.push(index)
  })
  return batch
}
