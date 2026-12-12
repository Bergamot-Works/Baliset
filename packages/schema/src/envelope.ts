import { z } from "zod"

export const MAX_EVENT_BYTES = 32768
const MAX_KEYS = 100
const MAX_DEPTH = 5

const id = z.string().min(1).max(200)

// Iterative with early exit, so hostile nesting or breadth cannot overflow the stack.
// Returns the first problem: too deep, or a "__proto__" key (zod would drop it silently).
const scan = (bag: unknown) => {
  const stack: [unknown, number][] = [[bag, 1]]
  for (let item = stack.pop(); item; item = stack.pop()) {
    const [value, level] = item
    if (typeof value !== "object" || value === null) continue
    if (level > MAX_DEPTH) return `Nesting depth at most ${MAX_DEPTH}`
    if (Object.hasOwn(value, "__proto__"))
      return 'Key "__proto__" is not allowed'
    for (const child of Object.values(value)) stack.push([child, level + 1])
  }
}

// lib is ES2023 only (no DOM or node types), but TextEncoder exists in every runtime.
declare const TextEncoder: new () => { encode(s: string): Uint8Array }

const keyLimit = <T extends Record<string, unknown>>(bag: T) =>
  Object.keys(bag).length <= MAX_KEYS

// scan runs on z.unknown() first; z.record and z.json() only see bounded input.
const propertyBag = z
  .unknown()
  .check((ctx) => {
    const message = scan(ctx.value)
    if (message) ctx.issues.push({ code: "custom", message, input: ctx.value })
  })
  .pipe(
    z
      .record(z.string(), z.json())
      .refine(keyLimit, { error: `At most ${MAX_KEYS} keys` }),
  )

const nameVersion = z.strictObject({ name: z.string(), version: z.string() })

const base = z.strictObject({
  event_id: z.uuid({ version: "v7" }),
  event_name: id,
  timestamp: z.iso.datetime({ precision: 3 }),
  distinct_id: id,
  anonymous_id: id.optional(),
  session_id: id.optional(),
  properties: propertyBag,
  user_properties: propertyBag.optional(),
  groups: z
    .record(z.string(), z.string())
    .refine(keyLimit, { error: `At most ${MAX_KEYS} keys` })
    .optional(),
  context: z.strictObject({
    sdk: nameVersion,
    platform: z.enum(["web", "ios", "android", "server", "other"]),
    app_version: z.string().optional(),
    os: nameVersion.optional(),
    locale: z.string().optional(),
  }),
})

const sizeLimit = (event: unknown) =>
  new TextEncoder().encode(JSON.stringify(event)).length <= MAX_EVENT_BYTES

// Skip when a field already failed: the value may be unbounded and stringify could throw.
export const EventInput = base.refine(sizeLimit, {
  error: `Event over ${MAX_EVENT_BYTES} bytes serialized`,
  when: ({ issues }) => issues.length === 0,
})
export type EventInput = z.infer<typeof EventInput>

// No size refine: the limit applies to the input (ADR-0001); server fields add bytes.
export const StoredEvent = base.extend({
  project_id: z.uuid(),
  received_at: z.iso.datetime({ precision: 3 }),
  plan_version: z.number().int().positive().nullable(),
})
export type StoredEvent = z.infer<typeof StoredEvent>
