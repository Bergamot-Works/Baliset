import { Kysely, PostgresDialect } from "kysely"
import pg from "pg"

import type { DB } from "./types.generated"

export interface DbOptions {
  /** Longest wait for a connection, new or from the pool. Default: no limit. */
  connectTimeoutMs?: number
  /** Longest wait for the answer to one query. Default: no limit. */
  queryTimeoutMs?: number
  /** Called when an idle connection fails. The default prints the message, which can name hosts. */
  onIdleError?: (error: Error) => void
}

export function createDb(
  connectionString: string,
  {
    connectTimeoutMs,
    queryTimeoutMs,
    onIdleError = (error) => {
      console.error("Postgres idle client error:", error.message)
    },
  }: DbOptions = {},
): Kysely<DB> {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: connectTimeoutMs,
    query_timeout: queryTimeoutMs,
  })
  // An idle client can fail (restart, failover); without a listener Node exits.
  // The pool discards the client and opens a new one on next use.
  pool.on("error", (error) => onIdleError(error))
  // The pool listens only while a client is idle. If the connection drops during
  // a query, the query rejects, but the client's own error event would go
  // unhandled and end the process.
  pool.on("connect", (client) => {
    client.on("error", () => undefined)
  })
  if (queryTimeoutMs) {
    // pg only stops waiting for a query that timed out: its connection would go
    // back to the pool still busy and fail the queries after it. Ending the
    // client here makes the pool drop it. pg has no public "is busy" property.
    pool.on("release", (_error, client) => {
      const released = client as unknown as pg.Client & {
        _activeQuery: unknown
      }
      if (released._activeQuery) void released.end()
    })
  }
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
}

export function requireDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const url = env["DATABASE_URL"]
  if (!url) throw new Error("DATABASE_URL is not set")
  return url
}
