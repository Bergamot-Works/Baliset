import { type Kysely, sql } from "kysely"

// ADR-0006: Organization > Project > Environment. Every tenant-scoped table carries
// organization_id, and composite foreign keys keep a child in the same organization
// as its parent, so a row can never point across tenants. Indexes lead with
// organization_id so row-level security can be enabled without reshaping tables.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table organizations (
      id uuid primary key default gen_random_uuid(),
      name text not null check (length(name) between 1 and 200),
      slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      created_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create table projects (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations (id) on delete cascade,
      name text not null check (length(name) between 1 and 200),
      slug text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      created_at timestamptz not null default now(),
      unique (organization_id, slug),
      unique (id, organization_id)
    )
  `.execute(db)

  await sql`
    create table environments (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null,
      name text not null check (length(name) between 1 and 200),
      created_at timestamptz not null default now(),
      unique (project_id, name),
      unique (id, project_id),
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index environments_organization_id_idx on environments (organization_id, project_id)`.execute(
    db,
  )

  // key_hash is a hash of the full key, which is globally unique; ingest resolves
  // project and environment from the key alone. key_prefix is the non-secret part
  // shown in the management UI.
  await sql`
    create table api_keys (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      project_id uuid not null,
      environment_id uuid not null,
      name text not null check (length(name) between 1 and 200),
      key_prefix text not null,
      key_hash text not null unique,
      created_at timestamptz not null default now(),
      revoked_at timestamptz,
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade,
      foreign key (environment_id, project_id)
        references environments (id, project_id) on delete cascade
    )
  `.execute(db)
  await sql`create index api_keys_organization_id_idx on api_keys (organization_id, project_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table api_keys`.execute(db)
  await sql`drop table environments`.execute(db)
  await sql`drop table projects`.execute(db)
  await sql`drop table organizations`.execute(db)
}
