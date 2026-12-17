import { randomUUID } from "node:crypto"

import type { ClickHouseClient } from "@clickhouse/client"

import { createClickHouse, requireClickHouseUrl } from "./client"

export interface TempDatabase {
  client: ClickHouseClient
  database: string
  dispose(): Promise<void>
}

// Internal test helper (not exported from the package). Creates a throwaway
// database on the server at CLICKHOUSE_URL so a suite never touches dev data.
export async function withTempDatabase(
  adminUrl: string = requireClickHouseUrl(),
): Promise<TempDatabase> {
  const database = `baliset_test_${randomUUID().replaceAll("-", "")}`
  const admin = createClickHouse(adminUrl)
  const drop = () =>
    admin.command({ query: `DROP DATABASE IF EXISTS \`${database}\`` })
  let client: ClickHouseClient | undefined
  try {
    await admin.command({ query: `CREATE DATABASE \`${database}\`` })
    const url = new URL(adminUrl)
    url.pathname = `/${database}`
    client = createClickHouse(url.toString())
  } catch (error) {
    try {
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
