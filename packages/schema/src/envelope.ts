import { z } from "zod"

export const MAX_EVENT_BYTES = 32768
const MAX_KEYS = 100
const MAX_DEPTH = 5

const id = z.string().min(1).max(200)

const depth = (value: unknown): number =>
  typeof value === "object" && value !== null
    ? 1 + Math.max(0, ...Object.values(value).map(depth))
    : 0

// lib is ES2023 only (no DOM or node types), but TextEncoder exists in every runtime.
declare const TextEncoder: new () => { encode(s: string): Uint8Array }

const keyLimit = <T extends Record<string, unknown>>(bag: T) =>
  Object.keys(bag).length <= MAX_KEYS

const propertyBag = z
  .record(z.string(), z.json())
  .refine(keyLimit, { error: `At most ${MAX_KEYS} keys` })
  .refine((bag) => depth(bag) <= MAX_DEPTH, {
    error: `Nesting depth at most ${MAX_DEPTH}`,
  })

const nameVersion = z.strictObject({ name: z.string(), version: z.string() })

const base = z.strictObject({
  event_id: z.uuid({ version: "v7" }),
  event_name: id,
  timestamp: z.iso.datetime(),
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

const sizeError = { error: `Event over ${MAX_EVENT_BYTES} bytes serialized` }

export const EventInput = base.refine(sizeLimit, sizeError)
export type EventInput = z.infer<typeof EventInput>

export const StoredEvent = base
  .extend({
    project_id: z.uuid(),
    received_at: z.iso.datetime(),
    plan_version: z.number().int().positive().nullable(),
  })
  .refine(sizeLimit, sizeError)
export type StoredEvent = z.infer<typeof StoredEvent>
