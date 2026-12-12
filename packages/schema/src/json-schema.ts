import { z } from "zod"

import { EventInput, StoredEvent } from "./envelope"
import { Manifest } from "./manifest"
import {
  ObservedEvent,
  PlanSnapshot,
  ProjectSettings,
  ViolationRollup,
} from "./plan"

// Refinement limits (key counts, depth, byte size, uniqueness) are enforced by Zod only.
// unrepresentable: "any" lets refinements and z.json() convert to unconstrained schemas.
const toJson = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { unrepresentable: "any" })

export const jsonSchemas = {
  EventInput: toJson(EventInput),
  StoredEvent: toJson(StoredEvent),
  PlanSnapshot: toJson(PlanSnapshot),
  ProjectSettings: toJson(ProjectSettings),
  ViolationRollup: toJson(ViolationRollup),
  ObservedEvent: toJson(ObservedEvent),
  Manifest: toJson(Manifest),
}
