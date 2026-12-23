import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  type TempDatabase as TempClickHouse,
  withTempDatabase as withTempClickHouse,
} from "@baliset/clickhouse/testing"
import {
  type TempDatabase as TempPostgres,
  withTempDatabase as withTempPostgres,
} from "@baliset/db/testing"

import { freePort, startEntry } from "./test-utils"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))
const hasStores = process.env["DATABASE_URL"] && process.env["CLICKHOUSE_URL"]

// UUID version 7 with random contents: ADR-0008 dedupes on it.
const eventId = () => randomUUID().replace(/^(.{14})4/, "$17")

const event = (distinct_id: string, fields: Record<string, unknown> = {}) => ({
  event_id: eventId(),
  event_name: "checkout_started",
  timestamp: new Date().toISOString(),
  distinct_id,
  properties: { plan: "pro" },
  context: { sdk: { name: "curl", version: "0" }, platform: "server" },
  ...fields,
})

// What `mise run keys:create` runs.
function createKeyWithCli(databaseUrl: string) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "../../packages/db/src/keys-cli.ts",
      "create",
      "--project",
      "shop",
      "--environment",
      "production",
    ],
    {
      cwd: projectRoot,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: "utf8",
      timeout: 30_000,
    },
  )

  expect(result.status, result.stderr).toBe(0)

  return result.stdout.trim()
}

describe.skipIf(!hasStores)("from a new key to stored events", () => {
  let postgres: TempPostgres
  let clickhouse: TempClickHouse
  let service: ReturnType<typeof startEntry>
  let url: string
  let key: string

  beforeAll(async () => {
    ;[postgres, clickhouse] = await Promise.all([
      withTempPostgres(),
      withTempClickHouse(),
    ])
    key = createKeyWithCli(postgres.url)

    const port = await freePort()

    url = `http://127.0.0.1:${port}/events`
    service = startEntry("src/main.ts", {
      env: {
        CLICKHOUSE_URL: clickhouse.url,
        DATABASE_URL: postgres.url,
        HOST: "127.0.0.1",
        LOG_LEVEL: "info",
        PORT: port,
      },
    })
    await service.waitForLine(({ msg }) => msg === "ingest started")
  }, 60_000)

  afterAll(async () => {
    service?.child.kill("SIGKILL")
    await service?.exited
    await postgres?.dispose()
    await clickhouse?.dispose()
  })

  const send = (body: string) =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/vnd.baliset.v1+json",
      },
      body,
    })

  // One row for each event, however many parts have merged (ADR-0008).
  async function stored(distinctId: string) {
    const result = await clickhouse.client.query({
      query: `SELECT * FROM events FINAL
        WHERE distinct_id = {distinctId:String}`,
      query_params: { distinctId },
      clickhouse_settings: {
        do_not_merge_across_partitions_select_final: 1,
        json_type_escape_dots_in_keys: 1,
      },
      format: "JSONEachRow",
    })

    // Sorted here: ClickHouse does not order UUIDs as their text sorts.
    const rows = await result.json<Record<string, string>>()

    return rows.sort((a, b) => a.event_id!.localeCompare(b.event_id!))
  }

  it("stores the good events of a mixed batch and lists the others", async () => {
    const events = [
      event("mixed"),
      event("mixed", { event_name: "" }),
      event("mixed"),
      event("mixed", { timestamp: "2020-01-01T00:00:00.000Z" }),
    ]
    const response = await send(JSON.stringify({ events }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      accepted: 2,
      rejected: [
        { index: 1, code: "invalid_event", field: "event_name" },
        { index: 3, code: "timestamp_out_of_range", field: "timestamp" },
      ],
    })

    const project = await postgres.db
      .selectFrom("projects")
      .select("id")
      .where("slug", "=", "shop")
      .executeTakeFirstOrThrow()

    expect(await stored("mixed")).toMatchObject(
      [events[0]!, events[2]!]
        .sort((a, b) => a.event_id.localeCompare(b.event_id))
        .map(({ event_id }) => ({
          event_id,
          project_id: project.id,
          environment: "production",
          properties: { plan: "pro" },
        })),
    )
  }, 30_000)

  it("counts each event once when a batch is sent again", async () => {
    const lastMonth = new Date(Date.now() - 40 * 86_400_000).toISOString()
    const body = JSON.stringify({
      events: [event("replay"), event("replay", { timestamp: lastMonth })],
    })

    // The client never reads this answer, so it does not know the outcome.
    const lost = await send(body)
    await lost.body?.cancel()

    const first = await stored("replay")

    expect(first).toHaveLength(2)

    // So that the second attempt is received in a later millisecond.
    await new Promise((resolve) => setTimeout(resolve, 5))

    const response = await send(body)

    expect(await response.json()).toEqual({ accepted: 2, rejected: [] })

    const second = await stored("replay")

    // The same two events, and each row is now the one of the second attempt.
    expect(second).toEqual(
      first.map((row) => ({ ...row, received_at: expect.any(String) })),
    )
    for (const [index, row] of second.entries()) {
      expect(row.received_at! > first[index]!.received_at!).toBe(true)
    }
  }, 30_000)
})
