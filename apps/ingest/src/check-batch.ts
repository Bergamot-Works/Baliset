import {
  EventInput,
  type PlanMatcher,
  type StoredEvent,
  type ViolationRollup,
  type ViolationRule,
} from "@baliset/schema"

type RejectionCode =
  | ViolationRule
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
    match,
    receivedAt,
    projectId,
    environment,
  }: {
    match: PlanMatcher
    receivedAt: Date
    projectId: string
    environment: string
  },
) {
  const events: StoredEvent[] = []
  const indexes: number[] = []
  const rejected: Rejection[] = []
  const quarantined: { event: StoredEvent; rules: ViolationRule[] }[] = []
  const heldIndexes: number[] = []
  const counts = new Map<string, ViolationRollup>()
  const received_at = receivedAt.toISOString()
  inputs.forEach((input, index) => {
    const checked = checkEvent(input, receivedAt.getTime())
    if ("code" in checked) {
      rejected.push({ index, ...checked })
      return
    }
    const { event_name, properties } = checked
    const { version, mode, rules } = match(event_name, properties)
    // Project, receipt day and the version for a given name are fixed per batch.
    for (const rule of rules) {
      const key = `${rule}:${event_name}`
      const prior = counts.get(key)
      if (prior) prior.count++
      else
        counts.set(key, {
          project_id: projectId,
          day: received_at.slice(0, 10),
          event_name,
          plan_version: version,
          rule,
          count: 1,
        })
    }
    const first = rules[0]
    if (first && mode === "reject") {
      rejected.push({
        index,
        code: first,
        field: first === "unplanned_event" ? "event_name" : "properties",
      })
      return
    }
    const event = {
      ...checked,
      project_id: projectId,
      environment,
      received_at,
      plan_version: version,
    }
    if (first && mode === "quarantine") {
      quarantined.push({ event, rules })
      heldIndexes.push(index)
    } else {
      events.push(event)
      indexes.push(index)
    }
  })
  // Writer refusals address the concatenation of both groups.
  return {
    events,
    indexes: indexes.concat(heldIndexes),
    rejected,
    heldIndexes,
    metadata: { quarantined, violations: [...counts.values()] },
  }
}
