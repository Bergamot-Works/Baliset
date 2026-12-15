import { type Kysely, sql } from "kysely"

// Plugin configuration is organization-scoped (ADR-0006), so SSO and SCIM settings are
// per tenant. Values are opaque JSON owned by the plugin.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table plugin_config (
      organization_id uuid not null references organizations (id) on delete cascade,
      plugin_id text not null check (length(plugin_id) between 1 and 200),
      key text not null check (length(key) between 1 and 200),
      value jsonb not null,
      updated_at timestamptz not null default now(),
      primary key (organization_id, plugin_id, key)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table plugin_config`.execute(db)
}
