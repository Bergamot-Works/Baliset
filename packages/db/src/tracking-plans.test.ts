import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiKey } from "./api-keys"
import { type TempDatabase, withTempDatabase } from "./testing"
import { findTrackingPlan } from "./tracking-plans"

describe.skipIf(!process.env["DATABASE_URL"])(
  "tracking plans in Postgres",
  () => {
    let temp: TempDatabase

    beforeEach(async () => {
      temp = await withTempDatabase()
    })
    afterEach(() => temp.dispose())

    it("loads no plan until a snapshot is published", async () => {
      const { id: projectId } = await temp.db
        .insertInto("projects")
        .values({
          organization_id: await temp.db
            .insertInto("organizations")
            .values({ name: "default", slug: "default" })
            .returning("id")
            .executeTakeFirstOrThrow()
            .then((row) => row.id),
          name: "shop",
          slug: "shop",
        })
        .returning("id")
        .executeTakeFirstOrThrow()

      expect(await findTrackingPlan(temp.db, projectId)).toBeNull()
    })

    it("loads the current published snapshot", async () => {
      const { key } = await createApiKey(temp.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      void key

      const project = await temp.db
        .selectFrom("projects")
        .select("id")
        .where("slug", "=", "shop")
        .executeTakeFirstOrThrow()

      await temp.db.transaction().execute(async (trx) => {
        const plan = await trx
          .insertInto("tracking_plans")
          .values({
            organization_id: await trx
              .selectFrom("projects")
              .select("organization_id")
              .where("id", "=", project.id)
              .executeTakeFirstOrThrow()
              .then((row) => row.organization_id),
            project_id: project.id,
          })
          .returning("id")
          .executeTakeFirstOrThrow()

        await trx
          .insertInto("tracking_plan_versions")
          .values({
            organization_id: await trx
              .selectFrom("tracking_plans")
              .select("organization_id")
              .where("id", "=", plan.id)
              .executeTakeFirstOrThrow()
              .then((row) => row.organization_id),
            plan_id: plan.id,
            version: 3,
            snapshot: {
              version: 3,
              published_at: "2026-06-15T12:00:00.000Z",
              published_by: "maintainer",
              events: [],
            },
          })
          .execute()

        await trx
          .updateTable("tracking_plans")
          .set({ current_version: 3 })
          .where("id", "=", plan.id)
          .execute()
      })

      expect(await findTrackingPlan(temp.db, project.id)).toMatchObject({
        version: 3,
      })
    })
  },
)
