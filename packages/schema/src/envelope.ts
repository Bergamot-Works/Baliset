import { z } from "zod"

export const MAX_EVENT_BYTES = 32768
const MAX_KEYS = 100
const MAX_DEPTH = 5

const id = z.string().min(1).max(200)

// The same shape that common JSON body parsers refuse as prototype poisoning.
const hasConstructorPrototype = (value: object) => {
  if (!Object.hasOwn(value, "constructor")) return false
  const { constructor } = value as { constructor: unknown }
  return (
    typeof constructor === "object" &&
    constructor !== null &&
    Object.hasOwn(constructor, "prototype")
  )
}

// Iterative with early exit, so hostile nesting cannot overflow the stack.
// Returns the first problem: too many top-level keys, too deep, a "__proto__" key
// (zod would drop it silently) or "constructor.prototype".
const scan = (bag: unknown) => {
  const stack: [unknown, number][] = [[bag, 1]]
  for (let item = stack.pop(); item; item = stack.pop()) {
    const [value, level] = item
    if (typeof value !== "object" || value === null) continue
    if (level > MAX_DEPTH) return `Nesting depth at most ${MAX_DEPTH}`
    if (level === 1 && Object.keys(value).length > MAX_KEYS)
      return `At most ${MAX_KEYS} keys`
    if (Object.hasOwn(value, "__proto__"))
      return 'Key "__proto__" is not allowed'
    if (hasConstructorPrototype(value))
      return 'Key "constructor.prototype" is not allowed'
    for (const child of Object.values(value)) stack.push([child, level + 1])
  }
}

// lib is ES2023 only (no DOM or node types), but TextEncoder exists in every runtime.
declare const TextEncoder: new () => { encode(s: string): Uint8Array }

// scan runs on z.unknown() first, so z.record and z.json() only see input with bounded depth and
// top-level key count (nested breadth is bounded by the size check alone).
const bag = <V extends z.ZodType>(value: V) =>
  z
    .unknown()
    .check((ctx) => {
      const message = scan(ctx.value)
      if (message)
        ctx.issues.push({ code: "custom", message, input: ctx.value })
    })
    .pipe(z.record(id, value))

const propertyBag = bag(z.json())

const label = z.string().min(1).max(200)
const nameVersion = z.strictObject({ name: label, version: label })

const base = z.strictObject({
  event_id: z.uuid({ version: "v7" }),
  event_name: id,
  timestamp: z.iso.datetime({ precision: 3 }),
  distinct_id: id,
  anonymous_id: id.optional(),
  session_id: id.optional(),
  properties: propertyBag,
  user_properties: propertyBag.optional(),
  groups: bag(id).optional(),
  context: z.strictObject({
    sdk: nameVersion,
    platform: z.enum(["web", "ios", "android", "server", "other"]),
    app_version: label.optional(),
    os: nameVersion.optional(),
    // Loose BCP 47 shape: language plus subtags, e.g. en, pt-BR, zh-Hant-TW.
    locale: z
      .string()
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$/)
      .optional(),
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
  environment: id,
})
export type StoredEvent = z.infer<typeof StoredEvent>
