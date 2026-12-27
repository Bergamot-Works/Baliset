import type { Kysely } from "kysely"

import type { DB, Json } from "./types.generated"

/** Loads the project's settings even before a plan has been published. */
export async function findTrackingPlan(
  db: Kysely<DB>,
  projectId: string,
): Promise<{ settings: { unplanned_mode: string }; snapshot: Json | null }> {
  const row = await db
    .selectFrom("projects")
    .leftJoin("tracking_plans", "tracking_plans.project_id", "projects.id")
    .leftJoin("tracking_plan_versions", (join) =>
      join
        .onRef("tracking_plan_versions.plan_id", "=", "tracking_plans.id")
        .onRef(
          "tracking_plan_versions.version",
          "=",
          "tracking_plans.current_version",
        ),
    )
    .select([
      "projects.unplanned_mode",
      "tracking_plans.current_version",
      "tracking_plan_versions.snapshot",
    ])
    .where("projects.id", "=", projectId)
    .executeTakeFirstOrThrow()

  if (row.current_version !== null && row.snapshot === null) {
    throw new Error("Missing published tracking plan")
  }
  return {
    settings: { unplanned_mode: row.unplanned_mode },
    snapshot: row.snapshot,
  }
}
