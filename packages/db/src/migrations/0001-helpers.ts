import { type Kysely, sql } from "kysely"

// Shared trigger functions: rows in append-only tables can be inserted, never changed
// or deleted directly. They go away only with their parent (organization or plan).
// TRUNCATE is blocked by a statement trigger; revoke TRUNCATE from application roles too.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function baliset_forbid_mutation() returns trigger as $$
    begin
      raise exception '% on % is not allowed: table is append-only', tg_op, tg_table_name
        using errcode = 'restrict_violation';
    end;
    $$ language plpgsql
  `.execute(db)

  // Blocks DELETE issued directly against a table, but allows the cascade that removes
  // a row because its parent was deleted: referential actions run one trigger level
  // deeper, so pg_trigger_depth() is above 1 there.
  await sql`
    create function baliset_forbid_direct_delete() returns trigger as $$
    begin
      if pg_trigger_depth() = 1 then
        raise exception 'DELETE on % is not allowed: table is append-only', tg_table_name
          using errcode = 'restrict_violation';
      end if;
      return old;
    end;
    $$ language plpgsql
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function baliset_forbid_direct_delete()`.execute(db)
  await sql`drop function baliset_forbid_mutation()`.execute(db)
}
