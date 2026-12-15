import { type Kysely, sql } from "kysely"

// ADR-0003 requires audit records for erasure and unmerge. Entries are append-only.
// Actors and targets are stored by id without foreign keys, so erasing a user or
// project never rewrites or removes history; organization_id is the only reference
// that is kept, and deleting an organization removes its log with it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table audit_log (
      id bigint generated always as identity primary key,
      organization_id uuid not null references organizations (id) on delete cascade,
      project_id uuid,
      actor_type text not null check (actor_type in ('user', 'api_key', 'system', 'plugin')),
      actor_id text,
      action text not null check (length(action) between 1 and 200),
      target_type text,
      target_id text,
      details jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    )
  `.execute(db)
  await sql`create index audit_log_organization_id_idx on audit_log (organization_id, created_at desc)`.execute(
    db,
  )
  await sql`
    create trigger audit_log_append_only
      before update on audit_log
      for each row execute function baliset_forbid_mutation()
  `.execute(db)
  await sql`
    create trigger audit_log_no_delete
      before delete on audit_log
      for each row execute function baliset_forbid_direct_delete()
  `.execute(db)
  await sql`
    create trigger audit_log_no_truncate
      before truncate on audit_log
      for each statement execute function baliset_forbid_mutation()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table audit_log`.execute(db)
}
