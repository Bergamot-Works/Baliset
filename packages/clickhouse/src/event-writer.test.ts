import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { type ClickHouseClient, ClickHouseError } from "@clickhouse/client"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import type { StoredEvent } from "@baliset/schema"

import { createClickHouse } from "./client"
import { createEventWriter, EventWriteError, toRow } from "./event-writer"
import { count, queryRows } from "./test-utils"
import { type TempDatabase, withTempDatabase } from "./testing"

const adminUrl = process.env["CLICKHOUSE_URL"]
const MARKER = "secret-marker"

const eventId = (n: number) =>
  `0190a1b2-c3d4-7e5f-8a6b-${String(n).padStart(12, "0")}`

function stored(
  n: number,
  properties: StoredEvent["properties"] = {},
): StoredEvent {
  return {
    event_id: eventId(n),
    event_name: "page_view",
    timestamp: "2026-12-10T10:00:00.123Z",
    distinct_id: "u1",
    properties,
    context: { sdk: { name: "web", version: "1.0.0" }, platform: "web" },
    project_id: "00000000-0000-4000-8000-000000000001",
    received_at: "2026-12-10T10:00:01.456Z",
    plan_version: null,
    environment: "production",
  }
}

// ClickHouse refuses this value: with escaped dots both keys are one path.
const refused = (n: number, text = "x") =>
  stored(n, { "a.b": 1, "a%2Eb": 2, text })

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  if (!(error instanceof EventWriteError)) {
    throw new Error("expected an EventWriteError", { cause: error })
  }
  return error
}

describe("toRow", () => {
  it("maps null and absent fields to the column defaults", () => {
    expect(toRow(stored(1, { a: 1 }))).toEqual({
      project_id: "00000000-0000-4000-8000-000000000001",
      environment: "production",
      event_id: eventId(1),
      event_name: "page_view",
      timestamp: "2026-12-10 10:00:00.123",
      received_at: "2026-12-10 10:00:01.456",
      distinct_id: "u1",
      anonymous_id: "",
      session_id: "",
      properties: { a: 1 },
      user_properties: {},
      groups: {},
      context: { sdk: { name: "web", version: "1.0.0" }, platform: "web" },
      plan_version: 0,
    })
  })

  it("keeps the optional fields that are present", () => {
    const optional = {
      anonymous_id: "anon",
      session_id: "s1",
      user_properties: { tier: "gold" },
      groups: { company: "acme" },
      plan_version: 3,
    }
    expect(toRow({ ...stored(1), ...optional })).toMatchObject(optional)
  })
})

describe("event writer (stubbed client)", () => {
  // Answers each insert in turn: an error rejects it, undefined stores it.
  function stub(...answers: (Error | undefined)[]) {
    const insert = vi.fn(
      async (params: Parameters<ClickHouseClient["insert"]>[0]) => {
        void params
        const answer = answers.shift()
        if (answer) throw answer
      },
    )
    const writer = createEventWriter({ insert } as unknown as ClickHouseClient)
    return { insert, writer }
  }
  const error = (code: string, message: string) =>
    new ClickHouseError({ code, message, type: "X" })
  const data = (message: string) => error("117", message)

  it("does not insert when there are no events", async () => {
    const { insert, writer } = stub()
    expect(await writer.write([])).toEqual([])
    expect(insert).not.toHaveBeenCalled()
  })

  it("sends one async insert and waits for it", async () => {
    const { insert, writer } = stub()
    expect(await writer.write([stored(1), stored(2)])).toEqual([])
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert.mock.calls[0]?.[0].clickhouse_settings).toMatchObject({
      async_insert: 1,
      wait_for_async_insert: 1,
    })
  })

  it("rejects nothing when the diagnostic only quotes a row number", async () => {
    const quoted = data('Cannot parse JSON object here: {"a":"(at row 1)"}')
    const { insert, writer } = stub(quoted, quoted)
    const { code } = await failure(writer.write([stored(1), stored(2)]))
    expect(code).toBe("117")
    for (const call of [1, 2]) {
      expect(insert.mock.calls[call]?.[0].clickhouse_settings).toMatchObject({
        async_insert: 0,
        input_format_parallel_parsing: 0,
      })
    }
    // The third insert is the named event alone; ClickHouse stored it.
    expect(insert).toHaveBeenCalledTimes(3)
    expect(insert.mock.calls[2]?.[0].values).toEqual([toRow(stored(1))])
  })

  it.each(["no row here", "(at row 0)", "(at row 3)"])(
    "throws when the diagnostic names no event of the batch: %s",
    async (message) => {
      const { insert, writer } = stub(data(message), data(message))
      const { code } = await failure(writer.write([stored(1), stored(2)]))
      expect(code).toBe("117")
      expect(insert).toHaveBeenCalledTimes(2)
    },
  )

  it("throws when the event alone fails for another reason", async () => {
    const { writer } = stub(
      data("(at row 1)"),
      data("(at row 1)"),
      error("241", "memory"),
    )
    expect((await failure(writer.write([stored(1), stored(2)]))).code).toBe(
      "241",
    )
  })

  it("limits a write to 6 seconds by default", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout")
    try {
      const { insert, writer } = stub()
      await writer.write([stored(1)])
      expect(timeout.mock.calls).toEqual([[6_000]])
      expect(insert.mock.calls[0]?.[0].abort_signal).toBe(
        timeout.mock.results[0]?.value,
      )
    } finally {
      timeout.mockRestore()
    }
  })

  it("throws any other error with its code only", async () => {
    const { insert, writer } = stub(error("60", `${MARKER} (at row 1)`))
    const thrown = await failure(writer.write([stored(1)]))
    expect(thrown.code).toBe("60")
    expect(thrown.cause).toBeUndefined()
    expect(`${thrown.stack}`).not.toContain(MARKER)
    expect(insert).toHaveBeenCalledTimes(1)
  })
})

describe("event writer deadline", () => {
  it("gives up on a server that does not answer", async () => {
    const server = createServer(() => undefined)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const client = createClickHouse(`http://127.0.0.1:${port}`, {
      logging: false,
    })
    try {
      const started = Date.now()
      const thrown = await failure(
        createEventWriter(client, { timeoutMs: 200 }).write([stored(1)]),
      )
      expect(thrown.code).toBe("DEADLINE_EXCEEDED")
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await client.close()
      server.closeAllConnections()
      server.close()
    }
  })
})

describe.skipIf(!adminUrl)("event writer (ClickHouse)", () => {
  let temp: TempDatabase
  let client: ClickHouseClient

  beforeAll(async () => {
    temp = await withTempDatabase()
    client = createClickHouse(temp.url, { logging: false })
  })
  afterAll(async () => {
    await client?.close()
    await temp?.dispose()
  })
  beforeEach(async () => {
    await temp.client.command({ query: "TRUNCATE TABLE events" })
  })

  const storedIds = async () =>
    (
      await queryRows<{ event_id: string }>(
        temp.client,
        "SELECT event_id FROM events ORDER BY event_id",
      )
    ).map((r) => r.event_id)

  const readProperties = async () => {
    const result = await temp.client.query({
      query:
        "SELECT properties, JSONAllPathsWithTypes(properties) AS types FROM events",
      format: "JSONEachRow",
      clickhouse_settings: {
        json_type_escape_dots_in_keys: 1,
        output_format_json_quote_64bit_integers: 0,
      },
    })
    const [row] = await result.json<{
      properties: Record<string, unknown>
      types: Record<string, string>
    }>()
    if (!row) throw new Error("no row stored")
    return row
  }

  it("stores every column", async () => {
    const event: StoredEvent = {
      ...stored(1),
      anonymous_id: "anon",
      session_id: "s1",
      user_properties: { tier: "gold" },
      groups: { company: "acme" },
      plan_version: 3,
    }
    expect(await createEventWriter(client).write([event])).toEqual([])
    expect(await queryRows(temp.client, "SELECT * FROM events")).toEqual([
      toRow(event),
    ])
  })

  it("stores JSON values as sent, except null and empty-object keys", async () => {
    const kept = {
      date: "2026-01-01",
      datetime: "2026-01-01T00:00:00.000Z",
      yes: true,
      mixed: [1, "a", true, null, { x: 1 }],
      flags: [true, "x"],
      numbers: [1, true],
      none: [],
      float: 0.1,
      whole: Number.MAX_SAFE_INTEGER,
    }
    const event = stored(1, { ...kept, dropped: null, empty: {} })
    expect(await createEventWriter(client).write([event])).toEqual([])
    const { properties, types } = await readProperties()
    expect(properties).toEqual(kept)
    expect(types).toMatchObject({
      date: "String",
      datetime: "String",
      yes: "Bool",
    })
  })

  // Ingest rejects keys that contain %2E because of this: with
  // json_type_escape_dots_in_keys such a key is the same path as a dotted key.
  it("stores a dotted key as a %2E path, apart from a nested key", async () => {
    const properties = { "a.b": 1, a: { b: 2 } }
    await createEventWriter(client).write([stored(1, properties)])
    const row = await readProperties()
    expect(row.properties).toEqual(properties)
    expect(Object.keys(row.types).sort()).toEqual(["a%2Eb", "a.b"])

    await temp.client.command({ query: "TRUNCATE TABLE events" })
    await createEventWriter(client).write([stored(2, { "a%2Eb": 1 })])
    expect((await readProperties()).properties).toEqual({ "a.b": 1 })
  })

  it("returns the refused positions and stores the rest", async () => {
    const events = [
      stored(0),
      refused(1),
      stored(2),
      refused(3),
      refused(4),
      stored(5),
    ]
    expect(await createEventWriter(client).write(events)).toEqual([1, 3, 4])
    expect(await storedIds()).toEqual([0, 2, 5].map(eventId))
  })

  it("stores nothing when every event is refused", async () => {
    const events = [refused(0), refused(1)]
    expect(await createEventWriter(client).write(events)).toEqual([0, 1])
    expect(await storedIds()).toEqual([])
  })

  it("is not misled by event data that contains a row number", async () => {
    // The unpaired surrogate makes ClickHouse quote the whole object.
    const spoof = stored(2, { text: "(at row 1)", bad: "\ud800" })
    const events = [stored(0, { text: "(at row 2)" }), stored(1), spoof]
    expect(await createEventWriter(client).write(events)).toEqual([2])
    expect(await storedIds()).toEqual([0, 1].map(eventId))
  })

  // Accepted limit: a refused value that most events share cannot be settled in
  // time, so the good events are not stored either.
  it("throws and stores nothing when a full batch has too many refusals", async () => {
    const events = Array.from({ length: 500 }, (_, i) =>
      i === 0 ? stored(0) : refused(i),
    )
    const writer = createEventWriter(client, { timeoutMs: 1_500 })
    expect((await failure(writer.write(events))).code).toBe("117")
    expect(await storedIds()).toEqual([])
  }, 20_000)

  it("counts a batch that is written twice once under FINAL", async () => {
    const writer = createEventWriter(client)
    await writer.write([stored(1), stored(2)])
    await writer.write([stored(1), stored(2)])
    expect(await count(temp.client, "events FINAL")).toBe(2)
  })

  it("prints no event data when an insert fails", async () => {
    const output: unknown[][] = []
    const spies = (["debug", "error", "info", "log", "warn"] as const).map(
      (method) =>
        vi.spyOn(console, method).mockImplementation((...args) => {
          output.push(args)
        }),
    )
    try {
      const events = [refused(0, MARKER), stored(1, { m: MARKER, s: "\ud800" })]
      expect(await createEventWriter(client).write(events)).toEqual([0, 1])
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(output).toEqual([])
  })
})
