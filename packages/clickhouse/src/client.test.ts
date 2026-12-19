import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createClickHouse, redactUrl, requireClickHouseUrl } from "./client"
import { type TempDatabase, withTempDatabase } from "./testing"

// Runs against a real ClickHouse. Set CLICKHOUSE_URL (mise run test:clickhouse
// provides one). Each suite creates, and drops, its own database.
const adminUrl = process.env["CLICKHOUSE_URL"]

describe("requireClickHouseUrl", () => {
  it("throws when CLICKHOUSE_URL is unset", () => {
    expect(() => requireClickHouseUrl({})).toThrow("CLICKHOUSE_URL is not set")
  })

  it("returns the value when set", () => {
    expect(
      requireClickHouseUrl({ CLICKHOUSE_URL: "http://u:p@127.0.0.1:8123" }),
    ).toBe("http://u:p@127.0.0.1:8123")
  })
})

describe("redactUrl", () => {
  it("hides user and password", () => {
    expect(redactUrl("http://baliset:secret@127.0.0.1:8123/baliset")).toBe(
      "http://***@127.0.0.1:8123/baliset",
    )
  })

  it("hides a password-only userinfo", () => {
    const out = redactUrl("http://:secret@127.0.0.1:8123/baliset")
    expect(out).not.toContain("secret")
    expect(out).toBe("http://***@127.0.0.1:8123/baliset")
  })

  it("leaves a URL without userinfo alone", () => {
    expect(redactUrl("http://127.0.0.1:8123/baliset")).toBe(
      "http://127.0.0.1:8123/baliset",
    )
  })

  it("throws on an invalid URL without echoing it", () => {
    let message = ""
    try {
      redactUrl("not a url with secret")
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).not.toBe("")
    expect(message).not.toContain("secret")
  })
})

describe.skipIf(!adminUrl)("clickhouse client and temp database", () => {
  let temp: TempDatabase | undefined

  beforeAll(async () => {
    temp = await withTempDatabase()
  })
  afterAll(async () => {
    await temp?.dispose()
  })

  it("reports a server version", async () => {
    const client = temp?.client
    if (!client) throw new Error("database not ready")
    const result = await client.query({
      query: "select version() as v",
      format: "JSONEachRow",
    })
    const rows = await result.json<{ v: string }>()
    expect(rows[0]?.v).toMatch(/\S/)
  })

  it("is bound to the temp database", async () => {
    const client = temp?.client
    if (!client) throw new Error("database not ready")
    const result = await client.query({
      query: "select currentDatabase() as d",
      format: "JSONEachRow",
    })
    expect(await result.json()).toEqual([{ d: temp?.database }])
  })

  it("inserts and reads a row back", async () => {
    const client = temp?.client
    if (!client) throw new Error("database not ready")
    await client.command({
      query:
        "CREATE TABLE t (id UInt32, name String) ENGINE = MergeTree ORDER BY id",
    })
    await client.insert({
      table: "t",
      values: [{ id: 1, name: "one" }],
      format: "JSONEachRow",
    })
    const result = await client.query({
      query: "select id, name from t",
      format: "JSONEachRow",
    })
    expect(await result.json()).toEqual([{ id: 1, name: "one" }])

    const admin = createClickHouse(adminUrl ?? "")
    try {
      const tables = await admin.query({
        query: "select database from system.tables where name = 't'",
        format: "JSONEachRow",
      })
      const found = (await tables.json<{ database: string }>()).map(
        (r) => r.database,
      )
      expect(found).toContain(temp?.database)
      expect(found).not.toContain("baliset")
    } finally {
      await admin.close()
    }
  })

  it("drops the database on dispose", async () => {
    const own = await withTempDatabase()
    const admin = createClickHouse(adminUrl ?? "")
    try {
      const exists = async () => {
        const result = await admin.query({
          query: "select name from system.databases where name = {n:String}",
          query_params: { n: own.database },
          format: "JSONEachRow",
        })
        return (await result.json()).length > 0
      }
      expect(await exists()).toBe(true)
      await own.dispose()
      expect(await exists()).toBe(false)
    } finally {
      await admin.close()
    }
  })
})
