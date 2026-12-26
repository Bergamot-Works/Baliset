import type { Kysely } from "kysely"
import { type MigrationResultSet, Migrator } from "kysely/migration"

import { migrationProvider } from "./migrations"

export function createMigrator<T>(db: Kysely<T>): Migrator {
  return new Migrator({ db, provider: migrationProvider })
}

function unwrap(result: MigrationResultSet): string[] {
  if (result.error) {
    throw result.error instanceof Error
      ? result.error
      : new Error(String(result.error))
  }
  return (result.results ?? []).map((r) => r.migrationName)
}

/** Apply every pending migration. Returns the names applied. */
export async function migrateToLatest<T>(db: Kysely<T>): Promise<string[]> {
  return unwrap(await createMigrator(db).migrateToLatest())
}

/** Revert the most recent migration. For development and CI only, never production. */
export async function migrateDown<T>(db: Kysely<T>): Promise<string[]> {
  return unwrap(await createMigrator(db).migrateDown())
}

/** Revert every migration. For development and CI only, never production. */
export async function migrateAllDown<T>(db: Kysely<T>): Promise<string[]> {
  const migrator = createMigrator(db)
  const reverted: string[] = []
  for (;;) {
    const names = unwrap(await migrator.migrateDown())
    if (names.length === 0) return reverted
    reverted.push(...names)
  }
}

export async function migrationStatus<T>(
  db: Kysely<T>,
): Promise<{ name: string; appliedAt: Date | undefined }[]> {
  const all = await createMigrator(db).getMigrations()
  return all.map((m) => ({ name: m.name, appliedAt: m.executedAt }))
}

/** Whether every migration of this build is applied. Reads only. */
export async function allMigrationsApplied<T>(db: Kysely<T>): Promise<boolean> {
  return (await migrationStatus(db)).every((m) => m.appliedAt !== undefined)
}
