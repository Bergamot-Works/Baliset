import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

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

describe("createClickHouse options", () => {
  it("stops waiting after requestTimeoutMs", async () => {
    const server = createServer(() => undefined)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const client = createClickHouse(`http://127.0.0.1:${port}`, {
      logging: false,
      requestTimeoutMs: 100,
    })
    try {
      await expect(client.command({ query: "SELECT 1" })).rejects.toThrow(
        /timeout/i,
      )
    } finally {
      await client.close()
      server.closeAllConnections()
      server.close()
    }
  })

  it.each([
    ["10 by default", undefined, "", 10],
    ["maxOpenConnections", 15, "", 15],
    ["max_open_connections in the URL", 15, "?max_open_connections=12", 12],
  ])(
    "limits concurrent inserts to %s",
    async (_name, maxOpenConnections, query, limit) => {
      let open = 0
      let most = 0
      const server = createServer((request, response) => {
        most = Math.max(most, ++open)
        request.resume()
        setTimeout(() => {
          open--
          response.end()
        }, 200)
      })
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      )
      const { port } = server.address() as AddressInfo
      const client = createClickHouse(`http://127.0.0.1:${port}/${query}`, {
        logging: false,
        maxOpenConnections,
      })
      try {
        await Promise.all(
          Array.from({ length: 20 }, () =>
            client.insert({
              table: "t",
              values: [{ a: 1 }],
              format: "JSONEachRow",
            }),
          ),
        )
        expect(most).toBe(limit)
      } finally {
        await client.close()
        server.closeAllConnections()
        server.close()
      }
    },
  )

  // The client logs a failed insert with its data at the default level.
  it("prints nothing with logging off, even if the URL sets a level", async () => {
    const spies = (["debug", "error", "info", "log", "warn"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => undefined),
    )
    try {
      const client = createClickHouse("http://127.0.0.1:1/x?log_level=TRACE", {
        logging: false,
      })
      await expect(
        client.insert({
          table: "t",
          values: [{ a: "secret-marker" }],
          format: "JSONEachRow",
        }),
      ).rejects.toThrow()
      await client.close()
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

describe.skipIf(!adminUrl)("clickhouse client and temp database", () => {
  let temp: TempDatabase | undefined

  beforeAll(async () => {
    temp = await withTempDatabase({ migrate: false })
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
    const own = await withTempDatabase({ migrate: false })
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
