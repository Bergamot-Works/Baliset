import { z } from "zod"

import {
  type EnforcementMode,
  type PlanProperty,
  type PlanSnapshot,
  type ProjectSettings,
  type UnplannedMode,
  ViolationRule,
} from "./plan"

export type PlanMatcher = (
  name: string,
  properties: Record<string, unknown>,
) => {
  version: number | null
  mode: EnforcementMode | UnplannedMode
  rules: ViolationRule[]
}

const datetime = z.iso.datetime()
const checks = {
  string: (value: unknown) => typeof value === "string",
  boolean: (value: unknown) => typeof value === "boolean",
  number: Number.isFinite,
  integer: Number.isInteger,
  datetime: (value: unknown) =>
    typeof value === "string" && datetime.safeParse(value).success,
  object: (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
}

function compileProperty(
  property: PlanProperty,
): (value: unknown) => ViolationRule | undefined {
  if (property.type === "enum") {
    const values = new Set(property.values)
    return (value) => {
      if (typeof value !== "string") return "wrong_type"
      return values.has(value) ? undefined : "invalid_enum"
    }
  }
  const valid =
    property.type === "array"
      ? (value: unknown) =>
          Array.isArray(value) && value.every(checks[property.items])
      : checks[property.type]
  return (value) => (valid(value) ? undefined : "wrong_type")
}

function indexProperties(properties: PlanProperty[]) {
  const fields = new Map<
    string,
    { required: boolean; check: ReturnType<typeof compileProperty> }
  >()
  let requiredCount = 0
  for (const property of properties) {
    if (property.required) requiredCount++
    fields.set(property.name, {
      required: property.required,
      check: compileProperty(property),
    })
  }
  return (values: Record<string, unknown>) => {
    let missing = requiredCount
    const rules = new Set<ViolationRule>()
    for (const key of Object.keys(values)) {
      const field = fields.get(key)
      if (!field) continue
      if (field.required) missing--
      const rule = field.check(values[key])
      if (rule) rules.add(rule)
    }
    if (missing) rules.add("missing_required")
    return ViolationRule.options.filter((rule) => rules.has(rule))
  }
}

/** Compile once per publication or settings change. Match only the supplied event properties. */
export function compilePlan(
  { unplanned_mode }: ProjectSettings,
  snapshot: PlanSnapshot | null,
): PlanMatcher {
  const events = new Map(
    snapshot?.events.map((event) => [
      event.name,
      { mode: event.mode, check: indexProperties(event.properties) },
    ]),
  )
  const version = snapshot?.version ?? null
  return (name, properties) => {
    const event = events.get(name)
    if (!event)
      return {
        version: null,
        mode: unplanned_mode,
        rules: unplanned_mode === "allow" ? [] : ["unplanned_event"],
      }
    return { version, mode: event.mode, rules: event.check(properties) }
  }
}
