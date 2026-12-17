import { randomUUID } from "node:crypto"

import type { ClickHouseClient } from "@clickhouse/client"

import { migrationsDir, readMigrationFiles } from "./sql-files"

// Row shape as stored in ClickHouse (see sql/0001_events.sql).
export interface EventRow {
  project_id: string
  environment: string
  event_id: string
  event_name: string
  timestamp: string
  received_at: string
  distinct_id: string
  anonymous_id: string
  session_id: string
  properties: Record<string, unknown>
  user_properties: Record<string, unknown>
  groups: Record<string, string>
  context: Record<string, unknown>
  plan_version: number
}

export const PROJECT_ID = "00000000-0000-4000-8000-000000000001"

// Deterministic valid row; override any field. Timestamps use the ClickHouse
// DateTime64 text form, UTC.
export function makeEvent(overrides: Partial<EventRow> = {}): EventRow {
  return {
    project_id: PROJECT_ID,
    environment: "production",
    event_id: "00000000-0000-7000-8000-000000000001",
    event_name: "page_view",
    timestamp: "2026-12-10 10:00:00.000",
    received_at: "2026-12-10 10:00:01.000",
    distinct_id: "u1",
    anonymous_id: "",
    session_id: "",
    properties: {},
    user_properties: {},
    groups: {},
    context: {},
    plan_version: 0,
    ...overrides,
  }
}

export function newEventId(): string {
  return randomUUID()
}

export async function insertEvents(
  client: ClickHouseClient,
  rows: EventRow[],
): Promise<void> {
  await client.insert({
    table: "events",
    values: rows,
    format: "JSONEachRow",
  })
}

export async function applyMigrations(client: ClickHouseClient): Promise<void> {
  for (const file of readMigrationFiles(migrationsDir)) {
    await client.command({ query: file.sql })
  }
}

export async function queryRows<T>(
  client: ClickHouseClient,
  query: string,
): Promise<T[]> {
  const result = await client.query({ query, format: "JSONEachRow" })
  return result.json<T>()
}

export async function count(
  client: ClickHouseClient,
  from: string,
): Promise<number> {
  const rows = await queryRows<{ n: string }>(
    client,
    `SELECT count() AS n FROM ${from}`,
  )
  return Number(rows[0]?.n)
}
