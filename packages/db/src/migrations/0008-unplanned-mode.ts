import { type Kysely, sql } from "kysely"

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table projects add column unplanned_mode text not null default 'allow'
      check (unplanned_mode in ('allow', 'reject', 'quarantine'))
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop column unplanned_mode`.execute(db)
}
