import { randomUUID } from "node:crypto"

import { type Kysely, sql } from "kysely"

import type { DB } from "./types.generated"

import { createDb, requireDatabaseUrl } from "./client"
import { migrateToLatest } from "./migrate"

export interface TempDatabase {
  db: Kysely<DB>
  url: string
  dispose(): Promise<void>
}

// Test helper, exported as @baliset/db/testing. Creates a throwaway database on
// the server at DATABASE_URL, so a suite never touches dev data, and migrates it
// unless `migrate` is false.
export async function withTempDatabase({
  adminUrl = requireDatabaseUrl(),
  migrate = true,
}: { adminUrl?: string; migrate?: boolean } = {}): Promise<TempDatabase> {
  const name = `baliset_test_${randomUUID().replaceAll("-", "")}`
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const admin = createDb(adminUrl)
  const db = createDb(url.toString())
  const dispose = async () => {
    try {
      await db.destroy()
      await sql
        .raw(`drop database if exists ${name} with (force)`)
        .execute(admin)
    } finally {
      await admin.destroy()
    }
  }
  try {
    await sql.raw(`create database ${name}`).execute(admin)
    if (migrate) await migrateToLatest(db)
  } catch (error) {
    // Cleanup must not hide the original failure.
    await dispose().catch(() => undefined)
    throw error
  }
  return { db, url: url.toString(), dispose }
}
