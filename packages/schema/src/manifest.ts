import { z } from "zod"

import type { PlanSnapshot } from "./plan"

import { PlanProperty } from "./plan"

export const Manifest = z.strictObject({
  manifest_version: z.literal(1),
  plan_version: z.number().int().positive(),
  events: z.array(
    z.strictObject({
      name: z.string().min(1).max(200),
      description: z.string().optional(),
      properties: z.array(PlanProperty),
    }),
  ),
})
export type Manifest = z.infer<typeof Manifest>

export const toManifest = (snapshot: PlanSnapshot): Manifest => ({
  manifest_version: 1,
  plan_version: snapshot.version,
  events: snapshot.events.map((e) => ({
    name: e.name,
    ...(e.description === undefined ? {} : { description: e.description }),
    properties: e.properties,
  })),
})
