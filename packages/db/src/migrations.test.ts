import { type Kysely, sql } from "kysely"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { DB } from "./types.generated"

import {
  allMigrationsApplied,
  migrateAllDown,
  migrateDown,
  migrateToLatest,
} from "./migrate"
import { migrationProvider } from "./migrations"
import { type TempDatabase, withTempDatabase } from "./testing"

// Runs against a real Postgres. Set DATABASE_URL (mise run db:up provides one).
// Each suite creates, and drops, its own database so it never touches dev data.
const adminUrl = process.env["DATABASE_URL"]

async function tableCount(db: Kysely<DB>): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    select count(*) as n from information_schema.tables
    where table_schema = 'public' and table_name not like 'kysely_%'
  `.execute(db)
  return Number(rows[0]?.n)
}

describe.skipIf(!adminUrl)("migration round trip", () => {
  let temp: TempDatabase | undefined

  beforeAll(async () => {
    temp = await withTempDatabase({ migrate: false })
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  it("applies up, down and up again", async () => {
    const db = temp?.db
    if (!db) throw new Error("database not ready")
    const applied = await migrateToLatest(db)
    expect(applied).toEqual(
      Object.keys(await migrationProvider.getMigrations()),
    )
    expect(await tableCount(db)).toBe(16)

    await migrateAllDown(db)
    expect(await tableCount(db)).toBe(0)

    await migrateToLatest(db)
    expect(await tableCount(db)).toBe(16)
  })
})

describe.skipIf(!adminUrl)("allMigrationsApplied", () => {
  let temp: TempDatabase | undefined

  beforeAll(async () => {
    temp = await withTempDatabase({ migrate: false })
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  it("is true only when every migration ran, and creates nothing", async () => {
    const db = temp?.db
    if (!db) throw new Error("database not ready")
    expect(await allMigrationsApplied(db)).toBe(false)
    const { rows } = await sql`
      select table_name from information_schema.tables
      where table_schema = 'public'
    `.execute(db)
    expect(rows).toEqual([])

    await migrateToLatest(db)
    expect(await allMigrationsApplied(db)).toBe(true)

    await migrateDown(db)
    expect(await allMigrationsApplied(db)).toBe(false)
  })
})

describe.skipIf(!adminUrl)("schema invariants", () => {
  let temp: TempDatabase | undefined
  let db: Kysely<DB>

  beforeAll(async () => {
    temp = await withTempDatabase()
    db = temp.db
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  async function id(query: Promise<{ rows: { id: string }[] }>) {
    return (await query).rows[0]?.id ?? ""
  }

  async function seedOrg(slug: string) {
    const organizationId = await id(
      sql<{ id: string }>`
        insert into organizations (name, slug) values (${slug}, ${slug}) returning id
      `.execute(db),
    )
    const projectId = await id(
      sql<{ id: string }>`
        insert into projects (organization_id, name, slug)
        values (${organizationId}, 'P', 'p') returning id
      `.execute(db),
    )
    return { organizationId, projectId }
  }

  async function seedReport(organizationId: string, projectId: string) {
    return id(
      sql<{ id: string }>`
        insert into saved_reports (organization_id, project_id, name, spec, spec_version)
        values (${organizationId}, ${projectId}, 'R', '{}'::jsonb, 1) returning id
      `.execute(db),
    )
  }

  async function seedDashboard(organizationId: string, projectId: string) {
    return id(
      sql<{ id: string }>`
        insert into dashboards (organization_id, project_id, name)
        values (${organizationId}, ${projectId}, 'D') returning id
      `.execute(db),
    )
  }

  async function seedPlan(organizationId: string, projectId: string) {
    return id(
      sql<{ id: string }>`
        insert into tracking_plans (organization_id, project_id)
        values (${organizationId}, ${projectId}) returning id
      `.execute(db),
    )
  }

  async function publish(
    organizationId: string,
    planId: string,
    version: number,
  ) {
    await sql`
      insert into tracking_plan_versions (organization_id, plan_id, version, snapshot)
      values (${organizationId}, ${planId}, ${version}, ${JSON.stringify({ version })}::jsonb)
    `.execute(db)
  }

  it("rejects a child row that points across tenants", async () => {
    const a = await seedOrg("org-a")
    const b = await seedOrg("org-b")
    await expect(
      sql`
        insert into environments (organization_id, project_id, name)
        values (${b.organizationId}, ${a.projectId}, 'E')
      `.execute(db),
    ).rejects.toThrow(/foreign key/i)
  })

  it("keeps project slugs unique per organization only", async () => {
    const a = await seedOrg("org-c")
    await seedOrg("org-d")
    await expect(
      sql`
        insert into projects (organization_id, name, slug)
        values (${a.organizationId}, 'Dup', 'p')
      `.execute(db),
    ).rejects.toThrow(/unique/i)
  })

  it("rejects a dashboard item whose report is in another project of the same organization", async () => {
    const { organizationId, projectId } = await seedOrg("org-e")
    const otherProjectId = await id(
      sql<{ id: string }>`
        insert into projects (organization_id, name, slug)
        values (${organizationId}, 'Q', 'q') returning id
      `.execute(db),
    )
    const dashboardId = await seedDashboard(organizationId, projectId)
    const sameProjectReport = await seedReport(organizationId, projectId)
    const otherProjectReport = await seedReport(organizationId, otherProjectId)

    await sql`
      insert into dashboard_items (organization_id, project_id, dashboard_id, report_id, position)
      values (${organizationId}, ${projectId}, ${dashboardId}, ${sameProjectReport}, 0)
    `.execute(db)
    await expect(
      sql`
        insert into dashboard_items (organization_id, project_id, dashboard_id, report_id, position)
        values (${organizationId}, ${projectId}, ${dashboardId}, ${otherProjectReport}, 1)
      `.execute(db),
    ).rejects.toThrow(/foreign key/i)
  })

  it("blocks update, direct delete and truncate on the audit log", async () => {
    const { organizationId } = await seedOrg("org-f")
    await sql`
      insert into audit_log (organization_id, actor_type, action)
      values (${organizationId}, 'system', 'test')
    `.execute(db)
    await expect(
      sql`update audit_log set action = 'x' where organization_id = ${organizationId}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/)
    await expect(
      sql`delete from audit_log where organization_id = ${organizationId}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/)
    await expect(sql`truncate audit_log`.execute(db)).rejects.toThrow(
      /append-only/,
    )
  })

  it("removes the audit log with its organization", async () => {
    const { organizationId } = await seedOrg("org-g")
    await sql`
      insert into audit_log (organization_id, actor_type, action)
      values (${organizationId}, 'system', 'test')
    `.execute(db)
    await sql`delete from organizations where id = ${organizationId}`.execute(
      db,
    )
    const { rows } = await sql`
      select 1 from audit_log where organization_id = ${organizationId}
    `.execute(db)
    expect(rows).toHaveLength(0)
  })

  it("keeps published plan versions immutable but lets them go with their plan", async () => {
    const { organizationId, projectId } = await seedOrg("org-h")
    const planId = await seedPlan(organizationId, projectId)
    await publish(organizationId, planId, 1)
    await expect(
      sql`update tracking_plan_versions set published_at = now() where plan_id = ${planId}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/)
    await expect(
      sql`delete from tracking_plan_versions where plan_id = ${planId}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/)
    await sql`delete from tracking_plans where id = ${planId}`.execute(db)
    const { rows } = await sql`
      select 1 from tracking_plan_versions where plan_id = ${planId}
    `.execute(db)
    expect(rows).toHaveLength(0)
  })

  it("only allows current_version to point at a published version", async () => {
    const { organizationId, projectId } = await seedOrg("org-i")
    const planId = await seedPlan(organizationId, projectId)
    await expect(
      sql`update tracking_plans set current_version = 7 where id = ${planId}`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/i)
    await publish(organizationId, planId, 1)
    await sql`update tracking_plans set current_version = 1 where id = ${planId}`.execute(
      db,
    )
  })

  it("rejects a snapshot that disagrees with its version or is not an object", async () => {
    const { organizationId, projectId } = await seedOrg("org-j")
    const planId = await seedPlan(organizationId, projectId)
    await expect(
      sql`
        insert into tracking_plan_versions (organization_id, plan_id, version, snapshot)
        values (${organizationId}, ${planId}, 3, '{"version":2}'::jsonb)
      `.execute(db),
    ).rejects.toThrow(/check/i)
    await expect(
      sql`
        insert into tracking_plan_versions (organization_id, plan_id, version, snapshot)
        values (${organizationId}, ${planId}, 1, 'null'::jsonb)
      `.execute(db),
    ).rejects.toThrow(/check/i)
  })

  it("lets a user who published a plan be deleted", async () => {
    const { organizationId, projectId } = await seedOrg("org-k")
    const planId = await seedPlan(organizationId, projectId)
    const userId = await id(
      sql<{ id: string }>`
        insert into users (email) values ('k@example.com') returning id
      `.execute(db),
    )
    await sql`
      insert into tracking_plan_versions (organization_id, plan_id, version, snapshot, published_by)
      values (${organizationId}, ${planId}, 1, '{"version":1}'::jsonb, ${userId})
    `.execute(db)
    await sql`delete from users where id = ${userId}`.execute(db)
  })

  it("distinguishes restricted memberships from all-project memberships", async () => {
    const { organizationId } = await seedOrg("org-l")
    const roleId = await id(
      sql<{ id: string }>`
        insert into roles (organization_id, name) values (${organizationId}, 'viewer') returning id
      `.execute(db),
    )
    const userId = await id(
      sql<{ id: string }>`
        insert into users (email) values ('l@example.com') returning id
      `.execute(db),
    )
    const { rows } = await sql<{ all_projects: boolean }>`
      insert into memberships (organization_id, user_id, role_id, all_projects)
      values (${organizationId}, ${userId}, ${roleId}, false) returning all_projects
    `.execute(db)
    expect(rows[0]?.all_projects).toBe(false)
  })
})
