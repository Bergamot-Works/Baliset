import { randomUUID } from "node:crypto"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { connect } from "node:net"

import type { FastifyInstance, InjectOptions } from "fastify"
import Fastify from "fastify"
import { sql } from "kysely"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import type { EventWriter } from "@baliset/clickhouse"
import { EventWriteError } from "@baliset/clickhouse"
import {
  type TempDatabase as TempClickHouse,
  withTempDatabase as withTempClickHouse,
} from "@baliset/clickhouse/testing"
import { createApiKey, generateApiKey, revokeApiKey } from "@baliset/db"
import {
  type TempDatabase as TempPostgres,
  withTempDatabase as withTempPostgres,
} from "@baliset/db/testing"
import { compilePlan } from "@baliset/schema"

import type { KeyStore } from "./keys"
import type { PlanStore } from "./plans"

import { buildApp } from "./app"
import { batchRoute } from "./batch-route"
import { loadConfig } from "./config"
import { startEntry, stubClickHouse, UNREACHABLE_STORES } from "./test-utils"

const MARKER = "secret-marker"
const MIB = 1024 * 1024
const access = {
  projectId: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c",
  environment: "production",
}
const plan = {
  version: 3,
  published_at: "2026-06-15T12:00:00.000Z",
  published_by: "maintainer",
  events: [
    {
      name: "checkout_started",
      mode: "reject" as const,
      properties: [],
    },
  ],
}

// UUID version 7 with random contents: ADR-0008 dedupes on it.
const eventId = () => randomUUID().replace(/^(.{14})4/, "$17")

const event = (fields: Record<string, unknown> = {}) => ({
  event_id: eventId(),
  event_name: "checkout_started",
  timestamp: new Date().toISOString(),
  distinct_id: "user_1",
  properties: { plan: "pro" },
  context: { sdk: { name: "curl", version: "0" }, platform: "server" },
  ...fields,
})

const post = (
  key: string | undefined,
  payload: InjectOptions["payload"],
  headers: Record<string, string> = {},
): InjectOptions => ({
  method: "POST",
  url: "/events",
  headers: {
    "content-type": "application/vnd.baliset.v1+json",
    ...(key !== undefined && { authorization: `Bearer ${key}` }),
    ...headers,
  },
  payload,
})

const invalidKey = {
  code: "invalid_key",
  title: "Unauthorized",
  status: 401,
}
const unavailable = {
  code: "unavailable",
  title: "Service Unavailable",
  status: 503,
}

describe("POST /events with stubbed stores", () => {
  const find = vi.fn<KeyStore["find"]>()
  const findPlan = vi.fn<PlanStore["find"]>()
  const write = vi.fn<EventWriter["write"]>()
  const ready = vi.fn<() => Promise<boolean>>()
  const key = generateApiKey()
  let app: FastifyInstance

  beforeAll(async () => {
    app = Fastify()
    await app.register(batchRoute, {
      keys: { find },
      plans: { find: findPlan },
      prefix: "/events",
      ready,
      writer: { write },
    })
  })
  afterAll(() => app.close())
  beforeEach(() => {
    find.mockReset().mockResolvedValue(access)
    findPlan
      .mockReset()
      .mockResolvedValue(compilePlan({ unplanned_mode: "allow" }, null))
    write.mockReset().mockResolvedValue([])
    ready.mockReset().mockResolvedValue(true)
  })

  it("looks up a plan once and stamps a valid match", async () => {
    findPlan.mockResolvedValue(compilePlan({ unplanned_mode: "allow" }, plan))

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(200)
    expect(findPlan).toHaveBeenCalledTimes(1)
    expect(findPlan).toHaveBeenCalledWith(access.projectId)
    expect(write.mock.calls[0]![0][0]?.plan_version).toBe(3)
  })

  it.each(["reject", "quarantine"] as const)(
    "applies %s without a snapshot",
    async (mode) => {
      findPlan.mockResolvedValue(compilePlan({ unplanned_mode: mode }, null))
      const response = await app.inject(
        post(key, { events: [event(), event()] }),
      )
      expect(response.json()).toEqual(
        mode === "reject"
          ? {
              accepted: 0,
              rejected: [0, 1].map((index) => ({
                index,
                code: "unplanned_event",
                field: "event_name",
              })),
            }
          : { accepted: 2, rejected: [], quarantined: [0, 1] },
      )
      const [normal, metadata] = write.mock.calls[0]!
      expect(normal).toEqual([])
      expect(metadata?.violations).toEqual([
        {
          project_id: access.projectId,
          event_name: "checkout_started",
          day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          rule: "unplanned_event",
          plan_version: null,
          count: 2,
        },
      ])
    },
  )

  it("maps both refusal lists and counts all broken rules after envelope checks", async () => {
    findPlan.mockResolvedValue(
      compilePlan(
        { unplanned_mode: "quarantine" },
        {
          ...plan,
          events: [
            {
              name: MARKER,
              mode: "reject",
              properties: [
                { name: "needed", type: "boolean", required: true },
                { name: "plan", type: "integer", required: true },
              ],
            },
            ...plan.events,
          ],
        },
      ),
    )
    write.mockResolvedValue([0, 2])
    const response = await app.inject(
      post(key, {
        events: [
          event({ event_name: "held" }),
          event({ event_name: MARKER, user_properties: { needed: true } }),
          event({ event_name: MARKER, timestamp: "invalid" }),
          event(),
          event({ event_name: "held" }),
        ],
      }),
    )
    expect(response.json()).toEqual({
      accepted: 1,
      quarantined: [0],
      rejected: [
        { index: 1, code: "missing_required", field: "properties" },
        { index: 2, code: "invalid_event", field: "timestamp" },
        { index: 3, code: "unstorable_event" },
        { index: 4, code: "unstorable_event" },
      ],
    })
    expect(
      write.mock.calls[0]![1]?.violations.map(({ rule, count }) => [
        rule,
        count,
      ]),
    ).toEqual([
      ["unplanned_event", 2],
      ["missing_required", 1],
      ["wrong_type", 1],
    ])
  })

  it("answers 503 when the plan lookup fails", async () => {
    findPlan.mockRejectedValue(new Error("postgres down"))

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(503)
    expect(response.headers["retry-after"]).toBe("5")
    expect(write).not.toHaveBeenCalled()
  })

  it("validates the batch body before looking up a plan", async () => {
    findPlan.mockRejectedValue(new Error("postgres down"))

    const response = await app.inject(post(key, { wrong: [] }))

    expect(response.statusCode).toBe(400)
    expect(findPlan).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it("answers 503 to every batch while the stores are not ready", async () => {
    ready.mockResolvedValue(false)

    for (const sent of [key, "bls_x", undefined]) {
      const response = await app.inject(post(sent, { events: [event()] }))

      expect(response.statusCode).toBe(503)
      expect(response.headers["retry-after"]).toMatch(/^[1-9]\d*$/)
      expect(response.json()).toEqual(unavailable)
    }

    expect(find).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it("stores the valid events for the project and environment of the key", async () => {
    const events = [event(), event({ event_name: "" }), event()]
    const before = Date.now()
    const response = await app.inject(post(key, { events }))

    expect(find).toHaveBeenCalledWith(key)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      accepted: 2,
      rejected: [{ index: 1, code: "invalid_event", field: "event_name" }],
    })
    expect(write).toHaveBeenCalledTimes(1)

    const [stored] = write.mock.calls[0]!

    expect(stored).toEqual(
      [events[0], events[2]].map((sent) => ({
        ...sent,
        environment: access.environment,
        plan_version: null,
        project_id: access.projectId,
        received_at: expect.any(String),
      })),
    )
    expect(Date.parse(stored[0]!.received_at)).toBeGreaterThanOrEqual(before)
  })

  it("lists events that ClickHouse refused at their place in the batch", async () => {
    write.mockResolvedValue([0, 2])

    const invalid = event({ event_name: "" })
    const events = [invalid, event(), event(), invalid, event(), invalid]
    const response = await app.inject(post(key, { events }))

    // The writer saw the events 1, 2 and 4.
    expect(response.json()).toEqual({
      accepted: 1,
      rejected: [
        { index: 0, code: "invalid_event", field: "event_name" },
        { index: 1, code: "unstorable_event" },
        { index: 3, code: "invalid_event", field: "event_name" },
        { index: 4, code: "unstorable_event" },
        { index: 5, code: "invalid_event", field: "event_name" },
      ],
    })
  })

  it("logs the places of refused events, and nothing else about them", async () => {
    const lines: string[] = []
    const logged = Fastify({
      logger: { level: "error", stream: { write: (line) => lines.push(line) } },
    })

    await logged.register(batchRoute, {
      keys: { find },
      plans: { find: findPlan },
      prefix: "/events",
      ready,
      writer: { write },
    })
    write.mockResolvedValue([1])
    await logged.inject(
      post(key, {
        events: [
          event({ event_name: "" }),
          event(),
          event({ distinct_id: MARKER }),
        ],
      }),
    )
    await logged.close()

    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toEqual({
      hostname: expect.any(String),
      indexes: [2],
      level: 50,
      msg: "ClickHouse refused events",
      pid: expect.any(Number),
      reqId: expect.any(String),
      time: expect.any(Number),
    })
  })

  it("answers 503 when the outcome of a write is unknown", async () => {
    write.mockRejectedValue(
      new EventWriteError("Event insert timed out", "DEADLINE_EXCEEDED"),
    )

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(503)
    expect(response.headers["retry-after"]).toMatch(/^[1-9]\d*$/)
    expect(response.json()).toEqual(unavailable)
  })

  it("answers 500 without a code for a bug", async () => {
    write.mockRejectedValue(new TypeError(MARKER))

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({
      title: "Internal Server Error",
      status: 500,
    })
  })

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["another scheme", `Basic ${key}`],
    ["a bare key", key],
    ["text after the key", `Bearer ${key} x`],
  ])("answers 401 for %s", async (_name, authorization) => {
    const response = await app.inject(
      post(
        undefined,
        { events: [event()] },
        authorization === undefined ? {} : { authorization },
      ),
    )

    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual(invalidKey)
    expect(response.headers["www-authenticate"]).toBe("Bearer")
    expect(find).not.toHaveBeenCalled()
  })

  it("accepts the scheme in any letter case", async () => {
    const response = await app.inject(
      post(
        undefined,
        { events: [event()] },
        { authorization: `bearer ${key}` },
      ),
    )

    expect(response.statusCode).toBe(200)
  })

  it.each([
    ["broken JSON", '{"events": [', "invalid_json"],
    ["an empty body", "", "invalid_json"],
    ["an array", "[]", "invalid_body"],
    ["null", "null", "invalid_body"],
    ["no events member", "{}", "invalid_body"],
    ["events that are no array", '{"events": {}}', "invalid_body"],
    ["zero events", '{"events": []}', "invalid_body"],
    ["another member", '{"events": [1], "x": 1}', "invalid_body"],
    ["a __proto__ member", '{"events": [1], "__proto__": {}}', "invalid_body"],
    [
      "a constructor.prototype member",
      '{"events": [1], "constructor": {"prototype": {}}}',
      "invalid_body",
    ],
  ])("answers 400 for %s", async (_name, payload, code) => {
    const response = await app.inject(post(key, payload))

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      code,
      title: "Bad Request",
      status: 400,
    })
    expect(write).not.toHaveBeenCalled()
  })

  it("answers 400 for invalid UTF-8", async () => {
    const [head, tail] = JSON.stringify({
      events: [event({ distinct_id: "RAW" })],
    }).split("RAW")
    const response = await app.inject(
      post(
        key,
        Buffer.concat([
          Buffer.from(head!),
          Buffer.from([0xc3, 0x28]),
          Buffer.from(tail!),
        ]),
      ),
    )

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: "invalid_json" })
    expect(write).not.toHaveBeenCalled()
  })

  it("keeps multi-byte characters", async () => {
    const response = await app.inject(
      post(key, { events: [event({ distinct_id: "zoë 🎵" })] }),
    )

    expect(response.statusCode).toBe(200)
    expect(write.mock.calls[0]![0][0]!.distinct_id).toBe("zoë 🎵")
  })

  it("rejects events that are no objects one by one", async () => {
    const response = await app.inject(
      post(key, { events: [null, 1, [], event()] }),
    )

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      accepted: 1,
      rejected: [0, 1, 2].map((index) => ({ index, code: "invalid_event" })),
    })
  })

  it("accepts 500 events and answers 413 for 501", async () => {
    const events = Array.from({ length: 501 }, () => event())
    const most = await app.inject(post(key, { events: events.slice(1) }))

    expect(most.statusCode).toBe(200)
    expect(findPlan).toHaveBeenCalledTimes(1)
    expect(most.json()).toEqual({ accepted: 500, rejected: [] })

    const over = await app.inject(post(key, { events }))

    expect(over.statusCode).toBe(413)
    expect(over.json()).toEqual({
      code: "too_many_events",
      title: "Payload Too Large",
      status: 413,
    })
    expect(write).toHaveBeenCalledTimes(1)
  })

  it("accepts a body of 1 MiB and answers 413 for one byte more", async () => {
    const body = JSON.stringify({ events: [event()] })
    const most = await app.inject(post(key, body.padEnd(MIB)))
    const over = await app.inject(post(key, body.padEnd(MIB + 1)))

    expect(most.statusCode).toBe(200)
    expect(over.statusCode).toBe(413)
    expect(over.json()).toEqual({
      code: "body_too_large",
      title: "Payload Too Large",
      status: 413,
    })
  })

  it.each([
    ["text/plain", { "content-type": "text/plain" }],
    ["unversioned JSON", { "content-type": "application/json" }],
    ["another version", { "content-type": "application/vnd.baliset.v2+json" }],
    ["another JSON type", { "content-type": "application/problem+json" }],
    ["a malformed type", { "content-type": "json" }],
    ["gzip", { "content-encoding": "gzip" }],
    ["br after identity", { "content-encoding": "identity, br" }],
  ])("answers 415 for %s", async (_name, headers) => {
    const response = await app.inject(post(key, { events: [event()] }, headers))

    expect(response.statusCode).toBe(415)
    expect(response.json()).toEqual({
      code: "unsupported_media_type",
      title: "Unsupported Media Type",
      status: 415,
    })
    expect(response.headers["accept-post"]).toBe(
      "application/vnd.baliset.v1+json",
    )
    expect(write).not.toHaveBeenCalled()
  })

  it.each([
    ["with a body", JSON.stringify({ events: [event()] })],
    ["without a body", undefined],
  ])("answers 415 for no content type, %s", async (_name, payload) => {
    const response = await app.inject({
      method: "POST",
      url: "/events",
      headers: { authorization: `Bearer ${key}` },
      ...(payload && { payload }),
    })

    expect(response.statusCode).toBe(415)
    expect(response.json()).toMatchObject({ code: "unsupported_media_type" })
  })

  it.each<Record<string, string>>([
    { "content-type": "application/vnd.baliset.v1+json; charset=utf-8" },
    { "content-type": "Application/VND.Baliset.V1+JSON" },
    { "content-encoding": "identity" },
  ])("accepts %j", async (headers) => {
    const response = await app.inject(
      post(key, JSON.stringify({ events: [event()] }), headers),
    )

    expect(response.statusCode).toBe(200)
    expect(response.headers["content-type"]).toBe(
      "application/vnd.baliset.v1+json; charset=utf-8",
    )
  })

  describe("prototype-poisoning keys", () => {
    const positions = {
      event: (raw: string) => ({ raw }),
      properties: (raw: string) => ({ properties: { raw } }),
      "nested properties": (raw: string) => ({
        properties: { a: [{ b: { raw } }] },
      }),
      user_properties: (raw: string) => ({ user_properties: { raw } }),
      groups: (raw: string) => ({ groups: { raw } }),
      context: (raw: string) => ({ context: { ...event().context, raw } }),
      sdk: (raw: string) => ({
        context: { ...event().context, sdk: { name: "a", version: "0", raw } },
      }),
      os: (raw: string) => ({
        context: { ...event().context, os: { name: "a", version: "0", raw } },
      }),
    }

    it.each(
      Object.keys(positions).flatMap((position) =>
        ['"__proto__":{"x":1}', '"constructor":{"prototype":{"x":1}}'].map(
          (member) => [position as keyof typeof positions, member] as const,
        ),
      ),
    )("in %s reject only that event: %s", async (position, member) => {
      const poisoned = JSON.stringify({
        events: [event(), event(positions[position]("RAW")), event()],
      }).replace('"raw":"RAW"', member)

      expect(poisoned).toContain(member)

      const response = await app.inject(post(key, poisoned))

      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({
        accepted: 2,
        rejected: [{ index: 1, code: "invalid_event" }],
      })
      expect(({} as { x?: unknown }).x).toBeUndefined()
    })
  })

  it("rejects an event nested as deeply as a body can be", async () => {
    const depth = 500_000
    const nested = JSON.stringify({
      events: [event({ properties: { a: 0 } })],
    }).replace('"a":0', `"a":${"[".repeat(depth)}${"]".repeat(depth)}`)
    const response = await app.inject(post(key, nested))

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      accepted: 0,
      rejected: [{ index: 0, code: "invalid_event", field: "properties" }],
    })
  })

  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "TRACE"] as const)(
    "answers 405 to %s, whatever the key, body or readiness",
    async (method) => {
      ready.mockResolvedValue(false)

      const response = await app.inject({
        method,
        url: "/events",
        headers: { "content-type": "text/plain", origin: "https://a.example" },
        ...(method !== "GET" && method !== "HEAD" && { payload: MARKER }),
      })

      expect(response.statusCode).toBe(405)
      expect(response.headers).toMatchObject({
        "access-control-allow-origin": "*",
        allow: "POST",
      })
      expect(response.headers["content-type"]).toMatch(
        /^application\/problem\+json/,
      )
      if (method !== "HEAD") {
        expect(response.json()).toEqual({
          code: "method_not_allowed",
          status: 405,
          title: "Method Not Allowed",
        })
      }
      expect(find).not.toHaveBeenCalled()
      expect(write).not.toHaveBeenCalled()
    },
  )

  it.each(["PROPFIND", "SEARCH", "LOCK"])(
    "answers 405 to %s too",
    async (method) => {
      const response = await app.inject({
        method: method as "GET",
        url: "/events",
      })

      expect(response.statusCode).toBe(405)
      expect(response.headers["allow"]).toBe("POST")
    },
  )

  it.each([
    "*/*",
    "application/*",
    "application/vnd.baliset.v1+json",
    "Application/VND.Baliset.V1+JSON; charset=utf-8",
    "application/json, text/plain, */*",
    "application/vnd.baliset.v1+json;q=0.1, */*;q=0",
    'application/vnd.baliset.v1+json;profile="a;q=0;b"',
  ])("answers a client that accepts %s", async (accept) => {
    const response = await app.inject(
      post(key, { events: [event()] }, { accept }),
    )

    expect(response.statusCode).toBe(200)
  })

  it.each([
    "",
    "application/json",
    "application/vnd.baliset.v9+json",
    "text/*",
    "application/vnd.baliset.v1+json;q=0",
    "application/vnd.baliset.v1+json; q=0.000, */*",
    "application/*;q=0, */*",
  ])("answers 406, storing nothing, to Accept: %s", async (accept) => {
    const response = await app.inject(
      post(key, { events: [event()] }, { accept }),
    )

    expect(response.statusCode).toBe(406)
    expect(response.headers["content-type"]).toMatch(
      /^application\/problem\+json/,
    )
    expect(response.json()).toEqual({
      code: "not_acceptable",
      status: 406,
      title: "Not Acceptable",
    })
    expect(write).not.toHaveBeenCalled()
  })

  it("answers 415, not 406, to a version it does not know", async () => {
    const newer = "application/vnd.baliset.v9+json"
    const response = await app.inject(
      post(key, "{}", { accept: newer, "content-type": newer }),
    )

    expect(response.statusCode).toBe(415)
  })

  it("refuses a key that stops working while the body arrives", async () => {
    find.mockResolvedValueOnce(access).mockResolvedValue(undefined)

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe("Bearer")
    expect(response.json()).toEqual(invalidKey)
    expect(write).not.toHaveBeenCalled()
  })

  it("takes the time of receipt before it checks the key again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })

    try {
      // One second inside the window of 365 days.
      const timestamp = new Date(Date.now() - 365 * 86_400_000 + 1_000)

      find.mockResolvedValueOnce(access).mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 5_000)
        return access
      })

      const response = await app.inject(
        post(key, {
          events: [event({ timestamp: timestamp.toISOString() })],
        }),
      )

      expect(response.json()).toEqual({ accepted: 1, rejected: [] })
    } finally {
      vi.useRealTimers()
    }
  })

  describe("batches in progress", () => {
    const MiB = 1024 * 1024

    async function limited(maxBytesInProgress?: number) {
      const server = Fastify()

      await server.register(batchRoute, {
        keys: { find },
        plans: { find: findPlan },
        maxBytesInProgress,
        prefix: "/events",
        ready,
        writer: { write },
      })

      return server
    }

    function heldWrites() {
      let finish = () => {}
      const writing = new Promise<number[]>((resolve) => {
        finish = () => resolve([])
      })

      write.mockReturnValue(writing)

      return () => finish()
    }

    // Bytes of whitespace count like any other.
    const body = (bytes: number) =>
      JSON.stringify({ events: [event()] }).padEnd(bytes, " ")

    it("refuses a batch that would pass the byte limit, then takes more", async () => {
      const server = await limited(MiB)
      const finish = heldWrites()
      const send = (bytes: number) => server.inject(post(key, body(bytes)))
      const held = send(MiB - 20_000)

      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))

      const refused = await send(30_000)

      expect(refused.statusCode).toBe(503)
      expect(refused.headers["retry-after"]).toBe("5")
      expect(refused.json()).toEqual(unavailable)

      const fitting = send(20_000)

      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2))
      finish()
      expect((await held).statusCode).toBe(200)
      expect((await fitting).statusCode).toBe(200)
      expect((await send(MiB)).statusCode).toBe(200)
      await server.close()
    })

    it("counts a small batch as 16 KiB", async () => {
      const server = await limited(32 * 1024)
      const finish = heldWrites()
      const send = () => server.inject(post(key, body(0)))
      const held = [send(), send()]

      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2))
      expect((await send()).statusCode).toBe(503)
      finish()
      await Promise.all(held)
      await server.close()
    })

    it("takes far more than 200 small batches at once by default", async () => {
      const finish = heldWrites()
      const held = Array.from({ length: 1_000 }, () =>
        app.inject(post(key, { events: [event()] })),
      )

      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1_000), 10_000)
      finish()

      const statuses = (await Promise.all(held)).map((r) => r.statusCode)

      expect(new Set(statuses)).toEqual(new Set([200]))
    }, 20_000)

    it("holds 32 MiB of bodies by default", async () => {
      const finish = heldWrites()
      const send = () => app.inject(post(key, body(MiB)))
      const held = Array.from({ length: 32 }, send)

      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(32), 10_000)
      expect((await send()).statusCode).toBe(503)
      finish()

      const statuses = (await Promise.all(held)).map((r) => r.statusCode)

      expect(new Set(statuses)).toEqual(new Set([200]))
    }, 20_000)

    it("counts a batch while its key is checked again", async () => {
      const server = await limited(16 * 1024)
      let finish = () => {}
      const checking = new Promise<typeof access>((resolve) => {
        finish = () => resolve(access)
      })
      const seen = new Set<string>()

      find.mockImplementation(async (sent) => {
        if (seen.has(sent)) return checking
        seen.add(sent)
        return access
      })

      const send = () =>
        server.inject(post(generateApiKey(), { events: [event()] }))
      const held = send()

      await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(2))
      expect((await send()).statusCode).toBe(503)
      expect(find).toHaveBeenCalledTimes(3)
      finish()
      expect((await held).statusCode).toBe(200)
      await server.close()
    })

    it("frees the room of a batch whose write fails", async () => {
      const server = await limited(16 * 1024)

      write.mockRejectedValueOnce(new EventWriteError(MARKER, "ECONNREFUSED"))

      const send = () => server.inject(post(key, { events: [event()] }))

      expect((await send()).statusCode).toBe(503)
      expect((await send()).statusCode).toBe(200)
      await server.close()
    })
  })

  it("writes nothing if the gate closed while the body arrived", async () => {
    ready.mockResolvedValueOnce(true).mockResolvedValue(false)

    const response = await app.inject(post(key, { events: [event()] }))

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual(unavailable)
    expect(write).not.toHaveBeenCalled()
  })

  it("parses a long Accept header of unfinished quotes quickly", async () => {
    const accept = `"${'\\"'.repeat(7_000)}`
    const start = performance.now()

    for (let i = 0; i < 20; i++) {
      await app.inject(post(key, { events: [event()] }, { accept }))
    }

    expect(performance.now() - start).toBeLessThan(500)
  })

  describe("CORS", () => {
    const origin = "https://shop.example"

    it.each<Record<string, string>>([{}, { origin }])(
      "answers a bare OPTIONS %j without a text error",
      async (headers) => {
        const response = await app.inject({
          method: "OPTIONS",
          url: "/events",
          headers,
        })

        expect(response.statusCode).toBe(204)
        expect(response.body).toBe("")
      },
    )

    it("lets a browser read which media type is accepted", async () => {
      const response = await app.inject(
        post(key, "x", { "content-type": "application/json", origin }),
      )

      expect(response.headers["access-control-expose-headers"]).toBe(
        "Retry-After, Accept-Post",
      )
    })

    it("answers a preflight without a key", async () => {
      const response = await app.inject({
        method: "OPTIONS",
        url: "/events",
        headers: {
          origin,
          "access-control-request-headers": "authorization,content-type",
          "access-control-request-method": "POST",
        },
      })

      expect(response.statusCode).toBe(204)
      expect(response.headers).toMatchObject({
        "access-control-allow-headers": "Accept, Authorization, Content-Type",
        "access-control-allow-methods": "POST",
        "access-control-allow-origin": "*",
      })
      expect(response.headers).not.toHaveProperty(
        "access-control-allow-credentials",
      )
      expect(find).not.toHaveBeenCalled()
    })

    it.each([
      [200, key, { events: [event()] }, {}],
      [400, key, "{", {}],
      [401, undefined, { events: [event()] }, {}],
      [413, key, " ".repeat(MIB + 1), {}],
      [415, key, "x", { "content-type": "text/plain" }],
      [503, key, { events: [event()] }, {}],
    ])(
      "lets any origin read a %i answer",
      async (status, authorization, payload, headers) => {
        if (status === 503) find.mockRejectedValue(new Error(MARKER))

        const response = await app.inject(
          post(authorization, payload, { origin, ...headers }),
        )

        expect(response.statusCode).toBe(status)
        expect(response.headers).toMatchObject({
          "access-control-allow-origin": "*",
          "access-control-expose-headers": "Retry-After, Accept-Post",
        })
      },
    )
  })

  it("checks the key before it reads the body", async () => {
    find.mockResolvedValue(undefined)

    // A server of its own: listening on the shared one would outlast this test.
    const server = Fastify()

    await server.register(batchRoute, {
      keys: { find },
      plans: { find: findPlan },
      prefix: "/events",
      ready,
      writer: { write },
    })
    await server.listen({ host: "127.0.0.1", port: 0 })

    const { port } = server.server.address() as AddressInfo
    const socket = connect(port, "127.0.0.1")

    // Announces a body, but never sends it.
    socket.write(
      `POST /events HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/vnd.baliset.v1+json\r\nContent-Length: 100\r\n\r\n`,
    )

    const [answer] = (await once(socket, "data")) as [Buffer]

    expect(answer.toString()).toMatch(/^HTTP\/1\.1 401 /)
    socket.destroy()
    await server.close()
  })
})

describe("POST /events without reachable stores", () => {
  const app = buildApp(
    loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" }),
  )

  afterAll(() => app.close())

  it("answers 503, since the stores never became ready", async () => {
    const response = await app.inject(
      post(generateApiKey(), { events: [event()] }),
    )

    expect(response.statusCode).toBe(503)
    expect(response.headers["retry-after"]).toMatch(/^[1-9]\d*$/)
    expect(response.json()).toEqual(unavailable)
  })

  it("keeps answering GET /health", async () => {
    const response = await app.inject({ method: "GET", url: "/health" })

    expect(response.statusCode).toBe(200)
  })

  it("keeps the prototype-poisoning guard on other routes", async () => {
    const guarded = buildApp(
      loadConfig({ ...UNREACHABLE_STORES, LOG_LEVEL: "silent" }),
    )

    guarded.post("/other", async () => ({ ok: true }))

    const response = await guarded.inject({
      method: "POST",
      url: "/other",
      headers: { "content-type": "application/json" },
      payload: '{"__proto__":{}}',
    })

    expect(response.statusCode).toBe(400)
    await guarded.close()
  })
})

const hasStores = process.env["DATABASE_URL"] && process.env["CLICKHOUSE_URL"]

describe.skipIf(!hasStores)("POST /events with real stores", () => {
  let postgres: TempPostgres
  let clickhouse: TempClickHouse
  let app: FastifyInstance
  let key: string

  const create = () =>
    createApiKey(postgres.db, {
      project: "shop",
      environment: "production",
      name: "test",
    })
  const build = () =>
    buildApp(
      loadConfig({
        CLICKHOUSE_URL: clickhouse.url,
        DATABASE_URL: postgres.url,
        LOG_LEVEL: "silent",
      }),
    )

  beforeAll(async () => {
    ;[postgres, clickhouse] = await Promise.all([
      withTempPostgres(),
      withTempClickHouse(),
    ])
    ;({ key } = await create())
    app = build()
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await postgres?.dispose()
    await clickhouse?.dispose()
  })

  it("stores a mixed batch and lists the rejections by index", async () => {
    const sent = event({ properties: { "a.b": 1, day: "2026-01-01" } })
    const response = await app.inject(
      post(key, {
        events: [
          event({ timestamp: "2020-01-01T00:00:00.000Z" }),
          sent,
          event({ properties: { n: 1e300 } }),
        ],
      }),
    )

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      accepted: 1,
      rejected: [
        { index: 0, code: "timestamp_out_of_range", field: "timestamp" },
        { index: 2, code: "unsafe_number", field: "properties" },
      ],
    })

    const project = await postgres.db
      .selectFrom("projects")
      .select("id")
      .where("slug", "=", "shop")
      .executeTakeFirstOrThrow()
    const rows = await clickhouse.client.query({
      query:
        "SELECT project_id, environment, event_id, distinct_id, properties FROM events",
      format: "JSONEachRow",
      clickhouse_settings: { json_type_escape_dots_in_keys: 1 },
    })

    expect(await rows.json()).toEqual([
      {
        project_id: project.id,
        environment: "production",
        event_id: sent.event_id,
        distinct_id: "user_1",
        properties: { "a.b": expect.anything(), day: "2026-01-01" },
      },
    ])
  })

  it("answers the same 401 for an unknown and a revoked key", async () => {
    const revoked = await create()

    await revokeApiKey(postgres.db, { id: revoked.id })

    for (const refused of [generateApiKey(), revoked.key]) {
      const response = await app.inject(post(refused, { events: [event()] }))

      expect(response.statusCode).toBe(401)
      expect(response.json()).toEqual(invalidKey)
    }
  })

  it("answers 503 after 2 seconds when the key lookup does not return", async () => {
    // Passes the readiness check before the table is locked.
    await app.inject(post(key, { events: [event()] }))

    await postgres.db.transaction().execute(async (transaction) => {
      await sql`lock table api_keys in access exclusive mode`.execute(
        transaction,
      )

      const start = performance.now()
      const response = await app.inject(
        post(generateApiKey(), { events: [event()] }),
      )
      const elapsed = performance.now() - start

      expect(response.statusCode).toBe(503)
      expect(elapsed).toBeGreaterThan(1_900)
      expect(elapsed).toBeLessThan(4_000)
    })
  }, 10_000)

  it("caches a key, so its revocation is not seen at once", async () => {
    const other = await create()
    const body = { events: [event()] }

    expect((await app.inject(post(other.key, body))).statusCode).toBe(200)
    await revokeApiKey(postgres.db, { id: other.id })
    expect((await app.inject(post(other.key, body))).statusCode).toBe(200)
  })
})

describe.skipIf(!hasStores)("an idle Postgres connection that fails", () => {
  it("is logged without its message", async () => {
    const postgres = await withTempPostgres()
    const service = startEntry("src/app.fixture.ts", {
      env: { DATABASE_URL: postgres.url },
    })

    try {
      try {
        const { msg } = await service.waitForLine((line) =>
          Boolean(line.msg?.startsWith("Server listening at ")),
        )
        const response = await fetch(
          `${msg!.replace("Server listening at ", "")}/ready`,
        )

        // The check leaves an idle connection behind. ClickHouse is not there.
        expect(response.status).toBe(503)
      } finally {
        // Dropping the database ends the connections to it.
        await postgres.dispose()
      }

      const line = await service.waitForLine(
        (entry) => entry.msg === "idle Postgres connection failed",
      )

      expect(line).toMatchObject({ level: 40, err: { code: "57P01" } })
      expect(service.output()).not.toContain("terminating connection")
    } finally {
      service.child.kill("SIGKILL")
      await service.exited
    }
  }, 60_000)
})

describe.skipIf(!hasStores)("inserts at the same time", () => {
  it("are limited to 100", async () => {
    const postgres = await withTempPostgres()
    let open = 0
    let most = 0
    // Holds each insert, as ClickHouse does until it has written the rows.
    const clickhouse = await stubClickHouse((_request, response) => {
      most = Math.max(most, ++open)
      setTimeout(() => {
        open--
        response.end()
      }, 500)
    })
    const app = buildApp(
      loadConfig({
        CLICKHOUSE_URL: clickhouse.url,
        DATABASE_URL: postgres.url,
        LOG_LEVEL: "silent",
      }),
    )

    try {
      const { key } = await createApiKey(postgres.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      const responses = await Promise.all(
        Array.from({ length: 120 }, () =>
          app.inject(post(key, { events: [event()] })),
        ),
      )

      expect(responses.map(({ statusCode }) => statusCode)).toEqual(
        responses.map(() => 200),
      )
      expect(most).toBe(100)
    } finally {
      await app.close()
      clickhouse.close()
      await postgres.dispose()
    }
  }, 60_000)
})

describe.skipIf(!hasStores)("the output of a failed batch", () => {
  // The service in its own process, so that client libraries that write to the
  // console are seen too.
  async function failingBatch(
    env: Record<string, string>,
    key: string,
    afterReady?: () => Promise<unknown>,
  ) {
    const service = startEntry("src/app.fixture.ts", { env })

    try {
      const { msg } = await service.waitForLine((line) =>
        Boolean(line.msg?.startsWith("Server listening at ")),
      )
      const base = msg!.replace("Server listening at ", "")
      const seen = service.lines().length

      if (afterReady) {
        expect((await fetch(`${base}/ready`)).status).toBe(200)
        await afterReady()
      }

      const response = await fetch(`${base}/events?q=${MARKER}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/vnd.baliset.v1+json",
        },
        body: JSON.stringify({
          events: [
            event({
              distinct_id: MARKER,
              event_name: MARKER,
              properties: { [MARKER]: MARKER },
            }),
          ],
        }),
      })
      const text = await response.text()

      await service.waitForLine(
        (line) => line.msg === "request completed" && line.route === "/events",
      )
      service.child.kill("SIGTERM")
      await service.exited

      // The first lines name the address that the service listens on.
      const output = service.output().split("\n").slice(seen).join("\n")

      expect(response.status).toBe(503)
      expect(response.headers.get("retry-after")).toBe("5")
      expect(JSON.parse(text)).toEqual(unavailable)
      expect(service.output()).not.toContain(MARKER)
      expect(service.output()).not.toContain(key)
      expect(output).not.toMatch(/127\.0\.0\.1|localhost|baliset_test_/)

      return service.lines().find((line) => line.msg === "request failed")
    } finally {
      service.child.kill("SIGKILL")
    }
  }

  it("returns a sanitized 503 when discovery fails after storing an event", async () => {
    const postgres = await withTempPostgres()
    const clickhouse = await withTempClickHouse()
    try {
      const { key } = await createApiKey(postgres.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      await failingBatch(
        { DATABASE_URL: postgres.url, CLICKHOUSE_URL: clickhouse.url },
        key,
        () =>
          clickhouse.client.command({
            query: "RENAME TABLE observed_events TO unavailable",
          }),
      )
      const result = await clickhouse.client.query({
        query: "SELECT event_name FROM events FINAL",
        format: "JSONEachRow",
      })
      expect(await result.json()).toEqual([{ event_name: MARKER }])
    } finally {
      await postgres.dispose()
      await clickhouse.dispose()
    }
  }, 60000)

  it("holds a code, but no event data or key, when the insert fails", async () => {
    const postgres = await withTempPostgres()
    const clickhouse = await withTempClickHouse()

    try {
      // The numbers make ClickHouse quote the event in its error message.
      await clickhouse.client.command({ query: "DROP TABLE events SYNC" })
      await clickhouse.client.command({
        query:
          "CREATE TABLE events (event_name UInt8, distinct_id UInt8) ENGINE = ReplacingMergeTree ORDER BY tuple()",
      })

      const quoted = clickhouse.client.insert({
        table: "events",
        values: [{ event_name: MARKER }],
        format: "JSONEachRow",
      })

      await expect(quoted).rejects.toThrow(MARKER)

      const { key } = await createApiKey(postgres.db, {
        project: "shop",
        environment: "production",
        name: "test",
      })
      const line = await failingBatch(
        { CLICKHOUSE_URL: clickhouse.url, DATABASE_URL: postgres.url },
        key,
      )

      expect(line).toMatchObject({
        level: 50,
        err: {
          type: "EventWriteError",
          code: expect.any(String),
          statusCode: 503,
        },
        req: { method: "POST", route: "/events" },
      })
    } finally {
      await postgres.dispose()
      await clickhouse.dispose()
    }
  }, 60_000)

  it("holds a code, but no event data or key, when the lookup fails", async () => {
    const [postgres, clickhouse] = await Promise.all([
      withTempPostgres(),
      withTempClickHouse(),
    ])

    try {
      const line = await failingBatch(
        { CLICKHOUSE_URL: clickhouse.url, DATABASE_URL: postgres.url },
        generateApiKey(),
        () => sql`drop table api_keys cascade`.execute(postgres.db),
      )

      expect(line).toMatchObject({
        level: 50,
        err: { code: "42P01", statusCode: 503 },
      })
    } finally {
      await postgres.dispose()
      await clickhouse.dispose()
    }
  }, 60_000)

  it("holds a code, but no key, host or credentials, when Postgres refuses the service", async () => {
    const url = new URL(process.env["DATABASE_URL"]!)

    url.username = MARKER
    url.password = MARKER
    url.pathname = `/${MARKER}`

    const line = await failingBatch(
      { DATABASE_URL: url.toString() },
      generateApiKey(),
    )

    expect(line).toMatchObject({
      level: 50,
      err: { code: expect.any(String), statusCode: 503 },
    })
  }, 60_000)
})
