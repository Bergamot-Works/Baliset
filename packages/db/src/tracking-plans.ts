import type { Kysely } from "kysely"

import type { DB, Json } from "./types.generated"

/** Loads the project's current immutable plan snapshot, or null if none is published. */
export async function findTrackingPlan(
  db: Kysely<DB>,
  projectId: string,
): Promise<Json | null> {
  const row = await db
    .selectFrom("tracking_plans")
    .innerJoin("tracking_plan_versions", (join) =>
      join
        .onRef("tracking_plan_versions.plan_id", "=", "tracking_plans.id")
        .onRef(
          "tracking_plan_versions.version",
          "=",
          "tracking_plans.current_version",
        ),
    )
    .select("tracking_plan_versions.snapshot as snapshot")
    .where("tracking_plans.project_id", "=", projectId)
    .executeTakeFirst()

  return row?.snapshot ?? null
}
