import { type Kysely, sql } from "kysely"

// ADR-0002: one tracking plan per project, published as immutable versions. The
// snapshot is the PlanSnapshot document from packages/schema, stored whole.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table tracking_plans (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null unique,
      current_version integer check (current_version > 0),
      created_at timestamptz not null default now(),
      unique (id, organization_id),
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index tracking_plans_organization_id_idx on tracking_plans (organization_id)`.execute(
    db,
  )

  await sql`
    create table tracking_plan_versions (
      organization_id uuid not null,
      plan_id uuid not null,
      version integer not null check (version > 0),
      snapshot jsonb not null check (
        jsonb_typeof(snapshot) = 'object' and snapshot -> 'version' = to_jsonb(version)
      ),
      published_at timestamptz not null default now(),
      -- A plain id with no foreign key: deleting a user must not rewrite history.
      published_by uuid,
      primary key (plan_id, version),
      foreign key (plan_id, organization_id)
        references tracking_plans (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index tracking_plan_versions_organization_id_idx on tracking_plan_versions (organization_id)`.execute(
    db,
  )
  // The active version must be one that was published. Deferred so a publish can insert
  // the version and advance the pointer in one transaction, in either order.
  await sql`
    alter table tracking_plans
      add constraint tracking_plans_current_version_fk
      foreign key (id, current_version)
      references tracking_plan_versions (plan_id, version)
      deferrable initially deferred
  `.execute(db)
  // A published version is never edited or deleted directly; it goes only with its plan.
  await sql`
    create trigger tracking_plan_versions_immutable
      before update on tracking_plan_versions
      for each row execute function baliset_forbid_mutation()
  `.execute(db)
  await sql`
    create trigger tracking_plan_versions_no_delete
      before delete on tracking_plan_versions
      for each row execute function baliset_forbid_direct_delete()
  `.execute(db)
  await sql`
    create trigger tracking_plan_versions_no_truncate
      before truncate on tracking_plan_versions
      for each statement execute function baliset_forbid_mutation()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table tracking_plans drop constraint tracking_plans_current_version_fk`.execute(
    db,
  )
  await sql`drop table tracking_plan_versions`.execute(db)
  await sql`drop table tracking_plans`.execute(db)
}
