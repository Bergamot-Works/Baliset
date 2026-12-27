import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiKey } from "./api-keys"
import { createMigrator, migrateToLatest } from "./migrate"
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

    it("defaults existing projects to allow and constrains updates", async () => {
      const result = await createMigrator(temp.db).migrateTo("0007-plugins")
      expect(result.error).toBeUndefined()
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

      await migrateToLatest(temp.db)
      expect(await findTrackingPlan(temp.db, projectId)).toEqual({
        settings: { unplanned_mode: "allow" },
        snapshot: null,
      })
      await expect(
        temp.db
          .updateTable("projects")
          .set({ unplanned_mode: "invalid" })
          .where("id", "=", projectId)
          .execute(),
      ).rejects.toMatchObject({ code: "23514" })
    })

    it("fails closed for a missing project or broken publication", async () => {
      await createApiKey(temp.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      await expect(
        findTrackingPlan(temp.db, "00000000-0000-0000-0000-000000000000"),
      ).rejects.toThrow()
      await temp.db.transaction().execute(async (trx) => {
        const project = await trx
          .selectFrom("projects")
          .selectAll()
          .where("slug", "=", "shop")
          .executeTakeFirstOrThrow()
        await trx
          .insertInto("tracking_plans")
          .values({
            project_id: project.id,
            organization_id: project.organization_id,
            current_version: 1,
          })
          .execute()
        await expect(findTrackingPlan(trx, project.id)).rejects.toThrow()
        await trx
          .updateTable("tracking_plans")
          .set({ current_version: null })
          .execute()
      })
    })

    it("loads the current published snapshot", async () => {
      await createApiKey(temp.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      await createApiKey(temp.db, {
        project: "other",
        environment: "production",
        name: "test",
      })
      const other = await temp.db
        .updateTable("projects")
        .set({ unplanned_mode: "reject" })
        .where("slug", "=", "other")
        .returning("id")
        .executeTakeFirstOrThrow()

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

      expect(await findTrackingPlan(temp.db, other.id)).toEqual({
        settings: { unplanned_mode: "reject" },
        snapshot: null,
      })
      expect(await findTrackingPlan(temp.db, project.id)).toMatchObject({
        snapshot: { version: 3 },
      })
    })
  },
)
