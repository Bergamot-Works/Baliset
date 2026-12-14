import { Kysely, PostgresDialect } from "kysely"
import pg from "pg"

import type { DB } from "./types.generated"

export function createDb(connectionString: string): Kysely<DB> {
  const pool = new pg.Pool({ connectionString, max: 10 })
  // An idle client can fail (restart, failover); without a listener Node exits.
  // The pool discards the client and opens a new one on next use.
  pool.on("error", (error) => {
    console.error("Postgres idle client error:", error.message)
  })
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
}

export function requireDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const url = env["DATABASE_URL"]
  if (!url) throw new Error("DATABASE_URL is not set")
  return url
}
