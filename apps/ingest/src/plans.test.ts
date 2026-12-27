import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiKey, findTrackingPlan } from "@baliset/db"
import { withTempDatabase } from "@baliset/db/testing"
import type { PlanSnapshot as PlanSnapshotData } from "@baliset/schema"

import { createPlanStore, PlanLookupError } from "./plans"

const snapshot = (version: number = 1) => ({
  version,
  published_at: "2026-06-15T12:00:00.000Z",
  published_by: "maintainer",
  note: "published",
  events: [
    {
      name: "checkout_completed",
      mode: "reject" as const,
      properties: [],
    },
  ],
})

describe("createPlanStore", () => {
  it("caches a published plan for less than 60 seconds", async () => {
    let now = 1_000
    const lookup = vi.fn(async () => snapshot())
    const plans = createPlanStore(lookup, { now: () => now })

    expect(await plans.find("project-a")).toEqual(snapshot())
    now += 59_999
    expect(await plans.find("project-a")).toEqual(snapshot())
    expect(lookup).toHaveBeenCalledTimes(1)

    now += 2_001
    lookup.mockResolvedValue(snapshot(2))
    expect(await plans.find("project-a")).toEqual(snapshot(2))
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("starts TTL from lookup start, not lookup completion", async () => {
    let now = 1_000
    const lookup = vi.fn(async () => {
      now += 40_000
      return snapshot()
    })
    const plans = createPlanStore(lookup, { now: () => now, ttlMs: 60_000 })

    expect(await plans.find("project-a")).toEqual(snapshot())
    now += 19_000
    expect(await plans.find("project-a")).toEqual(snapshot())
    expect(lookup).toHaveBeenCalledTimes(1)

    now += 2_001
    lookup.mockResolvedValue(snapshot(2))
    expect(await plans.find("project-a")).toEqual(snapshot(2))
  })

  it("caches no-plan results", async () => {
    const lookup = vi.fn(async () => null)
    const plans = createPlanStore(lookup)

    expect(await plans.find("project-a")).toBeNull()
    expect(await plans.find("project-a")).toBeNull()
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it("shares an in-flight lookup for concurrent requests", async () => {
    let finish = () => {}
    const lookup = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(snapshot())
        }),
    )
    const plans = createPlanStore(lookup)

    const first = plans.find("project-a")
    const second = plans.find("project-a")
    expect(lookup).toHaveBeenCalledTimes(1)

    finish()
    await expect(Promise.all([first, second])).resolves.toEqual([
      snapshot(),
      snapshot(),
    ])
  })

  it("fails cold lookups and does not use stale entries after TTL expiry", async () => {
    let now = 1_000
    const lookup = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new Error("postgres down"))
    const plans = createPlanStore(lookup, { now: () => now, ttlMs: 100 })

    expect(await plans.find("project-a")).toEqual(snapshot())
    now += 100
    await expect(plans.find("project-a")).rejects.toMatchObject({
      code: "lookup_failed",
    })
  })

  describe.skipIf(!process.env["DATABASE_URL"])(
    "tracking-plan refresh in Postgres",
    () => {
      let temp: Awaited<ReturnType<typeof withTempDatabase>> | undefined

      beforeEach(async () => {
        temp = await withTempDatabase()
      }, 60_000)
      afterEach(async () => {
        await temp?.dispose()
      })

      it("refreshes a newly published current snapshot after 60 seconds", async () => {
        await createApiKey(temp!.db, {
          project: "shop",
          environment: "production",
          name: "test",
        })

        const project = await temp!.db
          .selectFrom("projects")
          .select(["id", "organization_id"])
          .where("slug", "=", "shop")
          .executeTakeFirstOrThrow()

        let now = 1_000
        const plans = createPlanStore(
          (projectId) => findTrackingPlan(temp!.db, projectId),
          { now: () => now },
        )

        expect(await plans.find(project.id)).toBeNull()

        const plan = await temp!.db
          .insertInto("tracking_plans")
          .values({
            organization_id: project.organization_id,
            project_id: project.id,
          })
          .returning("id")
          .executeTakeFirstOrThrow()

        await temp!.db.transaction().execute(async (trx) => {
          await trx
            .insertInto("tracking_plan_versions")
            .values({
              organization_id: project.organization_id,
              plan_id: plan.id,
              version: 1,
              snapshot: {
                version: 1,
                published_at: "2026-06-15T12:00:00.000Z",
                published_by: "maintainer",
                events: [],
              },
            })
            .execute()
          await trx
            .updateTable("tracking_plans")
            .set({ current_version: 1 })
            .where("id", "=", plan.id)
            .execute()
        })

        now += 60_000
        expect(await plans.find(project.id)).toMatchObject({ version: 1 })

        await temp!.db.transaction().execute(async (trx) => {
          await trx
            .insertInto("tracking_plan_versions")
            .values({
              organization_id: project.organization_id,
              plan_id: plan.id,
              version: 2,
              snapshot: {
                version: 2,
                published_at: "2026-06-15T12:01:00.000Z",
                published_by: "maintainer",
                events: [],
              },
            })
            .execute()
          await trx
            .updateTable("tracking_plans")
            .set({ current_version: 2 })
            .where("id", "=", plan.id)
            .execute()
        })

        expect(await plans.find(project.id)).toMatchObject({ version: 1 })
        now += 60_000
        expect(await plans.find(project.id)).toMatchObject({ version: 2 })
      })
    },
  )

  it("cooldowns failed refreshes for five seconds", async () => {
    let now = 1_000
    const lookup = vi.fn(async () => {
      throw new Error("postgres down")
    })
    const plans = createPlanStore(lookup, {
      now: () => now,
      negativeTtlMs: 5_000,
    })

    await expect(plans.find("project-a")).rejects.toBeInstanceOf(
      PlanLookupError,
    )
    await expect(plans.find("project-a")).rejects.toBeInstanceOf(
      PlanLookupError,
    )
    expect(lookup).toHaveBeenCalledTimes(1)

    now += 5_000
    await expect(plans.find("project-a")).rejects.toBeInstanceOf(
      PlanLookupError,
    )
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("bounds and expires negative cooldown entries", async () => {
    let now = 1_000
    const lookup = vi.fn(async () => {
      throw new Error("postgres down")
    })
    const plans = createPlanStore(lookup, {
      now: () => now,
      negativeTtlMs: 100,
      maxEntries: 2,
    })

    await expect(plans.find("a")).rejects.toBeInstanceOf(PlanLookupError)
    await expect(plans.find("b")).rejects.toBeInstanceOf(PlanLookupError)
    await expect(plans.find("c")).rejects.toBeInstanceOf(PlanLookupError)

    await expect(plans.find("a")).rejects.toBeInstanceOf(PlanLookupError)
    expect(lookup).toHaveBeenCalledTimes(4)

    now += 100
    await expect(plans.find("a")).rejects.toBeInstanceOf(PlanLookupError)
    expect(lookup).toHaveBeenCalledTimes(5)
  })

  it("recovers after the negative cooldown expires", async () => {
    let now = 1_000
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error("postgres down"))
      .mockResolvedValueOnce(snapshot())
    const plans = createPlanStore(lookup, {
      now: () => now,
      negativeTtlMs: 100,
    })

    await expect(plans.find("project-a")).rejects.toBeInstanceOf(
      PlanLookupError,
    )
    now += 100
    expect(await plans.find("project-a")).toEqual(snapshot())
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("rejects malformed snapshots per project", async () => {
    const lookup = vi.fn(async () => ({ version: "bad" }))
    const plans = createPlanStore(lookup)

    await expect(plans.find("project-a")).rejects.toMatchObject({
      code: "invalid_snapshot",
    })
  })

  it("rejects snapshots larger than the configured byte budget", async () => {
    const large: PlanSnapshotData = snapshot()
    large.events[0]!.properties = [
      {
        name: "payload",
        type: "string",
        required: false,
        description: "x".repeat(200),
      },
    ]
    const plans = createPlanStore(async () => large, { maxBytes: 100 })

    await expect(plans.find("project-a")).rejects.toMatchObject({
      code: "oversized_snapshot",
    })
  })

  it("evicts fitting entries when the aggregate byte budget is exceeded", async () => {
    const plans = createPlanStore(
      async (projectId) => snapshot(projectId === "a" ? 1 : 2),
      { maxBytes: 500 },
    )

    await plans.find("a")
    await plans.find("b")
    await plans.find("c")
    expect(await plans.find("a")).toMatchObject({ version: 1 })
  })

  it("evicts the oldest entry at the entry limit", async () => {
    const lookup = vi.fn(async (projectId: string) =>
      snapshot(projectId.length),
    )
    const plans = createPlanStore(lookup, { maxEntries: 2 })

    await plans.find("a")
    await plans.find("b")
    await plans.find("c")
    await plans.find("b")

    expect(lookup).toHaveBeenCalledTimes(3)
  })
})
