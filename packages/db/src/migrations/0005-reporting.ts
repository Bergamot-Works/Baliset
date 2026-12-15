import { type Kysely, sql } from "kysely"

// Saved reports store the report spec as JSONB; the spec, not SQL, is the abstraction
// boundary for analytics. spec_version lets the spec evolve without rewriting rows blindly.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table saved_reports (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null,
      name text not null check (length(name) between 1 and 200),
      spec jsonb not null,
      spec_version integer not null check (spec_version > 0),
      created_by uuid references users (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (id, organization_id),
      unique (id, project_id),
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index saved_reports_organization_id_idx on saved_reports (organization_id, project_id)`.execute(
    db,
  )

  await sql`
    create table dashboards (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null,
      name text not null check (length(name) between 1 and 200),
      created_by uuid references users (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (id, organization_id),
      unique (id, project_id),
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index dashboards_organization_id_idx on dashboards (organization_id, project_id)`.execute(
    db,
  )

  await sql`
    create table dashboard_items (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null,
      dashboard_id uuid not null,
      report_id uuid not null,
      position integer not null check (position >= 0),
      layout jsonb not null default '{}'::jsonb,
      unique (dashboard_id, position) deferrable initially deferred,
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade,
      foreign key (dashboard_id, project_id)
        references dashboards (id, project_id) on delete cascade,
      foreign key (report_id, project_id)
        references saved_reports (id, project_id) on delete cascade
    )
  `.execute(db)
  await sql`create index dashboard_items_organization_id_idx on dashboard_items (organization_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table dashboard_items`.execute(db)
  await sql`drop table dashboards`.execute(db)
  await sql`drop table saved_reports`.execute(db)
}
