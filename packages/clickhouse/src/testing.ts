import { randomUUID } from "node:crypto"

import type { ClickHouseClient } from "@clickhouse/client"

import { createClickHouse, requireClickHouseUrl } from "./client"
import { migrateToLatest } from "./migrate"

export interface TempDatabase {
  client: ClickHouseClient
  database: string
  url: string
  dispose(): Promise<void>
}

// Test helper, exported as @baliset/clickhouse/testing. Creates a throwaway
// database on the server at CLICKHOUSE_URL, so a suite never touches dev data,
// and migrates it unless `migrate` is false.
export async function withTempDatabase({
  adminUrl = requireClickHouseUrl(),
  migrate = true,
}: { adminUrl?: string; migrate?: boolean } = {}): Promise<TempDatabase> {
  const database = `baliset_test_${randomUUID().replaceAll("-", "")}`
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const admin = createClickHouse(adminUrl)
  const drop = () =>
    admin.command({ query: `DROP DATABASE IF EXISTS \`${database}\`` })
  let client: ClickHouseClient | undefined
  try {
    await admin.command({ query: `CREATE DATABASE \`${database}\`` })
    client = createClickHouse(url.toString())
    if (migrate) await migrateToLatest(client)
  } catch (error) {
    try {
      await client?.close()
      await drop()
    } finally {
      await admin.close()
    }
    throw error
  }
  const connected = client
  return {
    client: connected,
    database,
    url: url.toString(),
    async dispose() {
      try {
        await connected.close()
      } finally {
        try {
          await drop()
        } finally {
          await admin.close()
        }
      }
    },
  }
}
