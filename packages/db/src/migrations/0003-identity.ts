import { type Kysely, sql } from "kysely"

// Users are global to the instance; a membership links a user to an organization
// (ADR-0006), so a user may belong to several. Roles are organization-scoped.
// Permissions are plain keys granted to a role; what a key means is defined by core
// and the auth plugins, not by this schema.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table users (
      id uuid primary key default gen_random_uuid(),
      email text not null check (length(email) between 3 and 320),
      display_name text,
      created_at timestamptz not null default now(),
      disabled_at timestamptz
    )
  `.execute(db)
  await sql`create unique index users_email_lower_idx on users (lower(email))`.execute(
    db,
  )

  await sql`
    create table roles (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations (id) on delete cascade,
      name text not null check (length(name) between 1 and 100),
      is_system boolean not null default false,
      created_at timestamptz not null default now(),
      unique (organization_id, name),
      unique (id, organization_id)
    )
  `.execute(db)

  await sql`
    create table role_permissions (
      organization_id uuid not null,
      role_id uuid not null,
      permission text not null check (length(permission) between 1 and 100),
      primary key (role_id, permission),
      foreign key (role_id, organization_id)
        references roles (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index role_permissions_organization_id_idx on role_permissions (organization_id)`.execute(
    db,
  )

  await sql`
    create table memberships (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null,
      user_id uuid not null references users (id) on delete cascade,
      role_id uuid not null,
      -- true: every project in the organization. false: only projects listed in
      -- membership_projects, so a restricted member with no grants has no access.
      all_projects boolean not null default true,
      created_at timestamptz not null default now(),
      unique (organization_id, user_id),
      unique (id, organization_id),
      foreign key (organization_id) references organizations (id) on delete cascade,
      foreign key (role_id, organization_id) references roles (id, organization_id)
    )
  `.execute(db)
  await sql`create index memberships_user_id_idx on memberships (user_id)`.execute(
    db,
  )

  // Grants that apply when memberships.all_projects is false.
  await sql`
    create table membership_projects (
      organization_id uuid not null,
      membership_id uuid not null,
      project_id uuid not null,
      primary key (membership_id, project_id),
      foreign key (membership_id, organization_id)
        references memberships (id, organization_id) on delete cascade,
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade
    )
  `.execute(db)
  await sql`create index membership_projects_organization_id_idx on membership_projects (organization_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table membership_projects`.execute(db)
  await sql`drop table memberships`.execute(db)
  await sql`drop table role_permissions`.execute(db)
  await sql`drop table roles`.execute(db)
  await sql`drop table users`.execute(db)
}
