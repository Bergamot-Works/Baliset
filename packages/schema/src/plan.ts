import { z } from "zod"

export const name = z.string().min(1).max(200)

const Scalar = z.enum(["string", "number", "integer", "boolean", "datetime"])

const unique = (names: string[]) => new Set(names).size === names.length

// One discriminated union builder so PropertyType and PlanProperty share variants.
const typed = <S extends z.ZodRawShape>(shape: S) =>
  z.discriminatedUnion("type", [
    z.strictObject({ ...shape, type: z.enum([...Scalar.options, "object"]) }),
    z.strictObject({
      ...shape,
      type: z.literal("enum"),
      values: z
        .array(z.string().min(1))
        .min(1)
        .refine(unique, { error: "Duplicate enum value" }),
    }),
    z.strictObject({ ...shape, type: z.literal("array"), items: Scalar }),
  ])

export const PropertyType = typed({})
export type PropertyType = z.infer<typeof PropertyType>

export const PlanProperty = typed({
  name,
  required: z.boolean(),
  description: z.string().optional(),
})
export type PlanProperty = z.infer<typeof PlanProperty>

export const EnforcementMode = z.enum(["reject", "warn", "quarantine"])
export type EnforcementMode = z.infer<typeof EnforcementMode>

export const PlannedEvent = z.strictObject({
  name,
  description: z.string().optional(),
  mode: EnforcementMode,
  properties: z
    .array(PlanProperty)
    .refine((props) => unique(props.map((p) => p.name)), {
      error: "Duplicate property name",
    })
    .default([]),
})
export type PlannedEvent = z.infer<typeof PlannedEvent>

export const PlanSnapshot = z.strictObject({
  version: z.number().int().positive(),
  published_at: z.iso.datetime(),
  published_by: z.string().min(1),
  note: z.string().optional(),
  events: z.array(PlannedEvent).refine((e) => unique(e.map((x) => x.name)), {
    error: "Duplicate event name",
  }),
})
export type PlanSnapshot = z.infer<typeof PlanSnapshot>

export const UnplannedMode = z.enum(["allow", "reject", "quarantine"])
export type UnplannedMode = z.infer<typeof UnplannedMode>

export const ProjectSettings = z.strictObject({
  unplanned_mode: UnplannedMode.default("allow"),
})
export type ProjectSettings = z.infer<typeof ProjectSettings>

export const ObservedEvent = z
  .strictObject({
    project_id: z.uuid(),
    event_name: name,
    first_seen: z.iso.datetime(),
    last_seen: z.iso.datetime(),
    properties: z.record(
      name,
      z.enum([...Scalar.options, "object", "enum", "array"]),
    ),
  })
  .refine((e) => Date.parse(e.first_seen) <= Date.parse(e.last_seen), {
    error: "first_seen must not be after last_seen",
    path: ["last_seen"],
  })
export type ObservedEvent = z.infer<typeof ObservedEvent>

export const ViolationRule = z.enum([
  "unplanned_event",
  "missing_required",
  "wrong_type",
  "invalid_enum",
])
export type ViolationRule = z.infer<typeof ViolationRule>

export const ViolationRollup = z.strictObject({
  project_id: z.uuid(),
  day: z.iso.date(),
  event_name: name,
  plan_version: z.number().int().positive().nullable(),
  rule: ViolationRule,
  count: z.number().int().nonnegative(),
})
export type ViolationRollup = z.infer<typeof ViolationRollup>
