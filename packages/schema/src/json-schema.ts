import { z } from "zod"

import { EventInput, StoredEvent } from "./envelope"
import { Manifest } from "./manifest"
import {
  ObservedEvent,
  PlanSnapshot,
  ProjectSettings,
  ViolationRollup,
} from "./plan"

// Schemas with defaults use io: "input" so defaulted fields are optional for publishers.
// Refinement limits (key counts, depth, byte size, uniqueness) are enforced by Zod only, not in the JSON Schema.
export const jsonSchemas = {
  EventInput: z.toJSONSchema(EventInput),
  StoredEvent: z.toJSONSchema(StoredEvent),
  PlanSnapshot: z.toJSONSchema(PlanSnapshot, { io: "input" }),
  ProjectSettings: z.toJSONSchema(ProjectSettings, { io: "input" }),
  ViolationRollup: z.toJSONSchema(ViolationRollup),
  ObservedEvent: z.toJSONSchema(ObservedEvent),
  Manifest: z.toJSONSchema(Manifest),
}
