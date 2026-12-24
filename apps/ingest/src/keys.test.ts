import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  createApiKey,
  createDb,
  findApiKeys,
  generateApiKey,
  revokeApiKey,
} from "@baliset/db"
import { withTempDatabase } from "@baliset/db/testing"

import { createKeyStore } from "./keys"

const access = {
  projectId: "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c",
  environment: "production",
}

describe("createKeyStore", () => {
  let now: number
  const clock = { now: () => now }
  type Answers = (typeof access | undefined)[]
  const lookup = vi.fn<(keys: string[]) => Promise<Answers>>()
  const answer = (result?: typeof access) => async (keys: string[]) =>
    keys.map(() => result)

  beforeEach(() => {
    now = 1_000
    lookup.mockReset().mockImplementation(answer(access))
  })

  it.each([
    ["an empty string", ""],
    ["another prefix", `sk_${"a".repeat(43)}`],
    ["a short key", `bls_${"a".repeat(42)}`],
    ["a long key", `bls_${"a".repeat(44)}`],
    ["another alphabet", `bls_${"a".repeat(42)}+`],
    ["a trailing newline", `bls_${"a".repeat(43)}\n`],
  ])("does not look up %s", async (_name, key) => {
    const keys = createKeyStore(lookup, clock)

    expect(await keys.find(key)).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it("remembers a found key for less than 60 seconds", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()

    expect(await keys.find(key)).toEqual(access)
    now += 59_999
    expect(await keys.find(key)).toEqual(access)
    expect(lookup).toHaveBeenCalledTimes(1)

    now += 1
    lookup.mockImplementation(answer())
    expect(await keys.find(key)).toBeUndefined()
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("counts the 60 seconds from the start of the lookup", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()

    lookup.mockImplementationOnce(async () => {
      now += 1_500
      return [access]
    })
    await keys.find(key)
    now += 58_500
    await keys.find(key)

    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("remembers an unknown key for less than 10 seconds", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()

    lookup.mockImplementationOnce(answer())
    expect(await keys.find(key)).toBeUndefined()
    now += 9_999
    expect(await keys.find(key)).toBeUndefined()
    expect(lookup).toHaveBeenCalledTimes(1)

    now += 1
    expect(await keys.find(key)).toEqual(access)
  })

  it.each([
    ["found", 10_000, access],
    ["unknown", 1_000, undefined],
  ])(
    "remembers at most the newest %s keys, up to %i",
    async (_name, limit, result) => {
      const keys = createKeyStore(lookup, clock)
      const all = Array.from({ length: limit + 1 }, generateApiKey)

      lookup.mockImplementation(answer(result))
      for (const key of all) await keys.find(key)
      lookup.mockClear()

      await keys.find(all[1]!)
      await keys.find(all[limit]!)
      expect(lookup).not.toHaveBeenCalled()

      await keys.find(all[0]!)
      expect(lookup).toHaveBeenCalledTimes(1)
    },
  )

  it("shares one lookup between concurrent requests for a key", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()
    const all = await Promise.all([
      keys.find(key),
      keys.find(key),
      keys.find(generateApiKey()),
    ])

    expect(all).toEqual([access, access, access])
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it("looks up the keys that arrive during a query together in the next", async () => {
    const keys = createKeyStore(lookup, clock)
    const [first, ...rest] = Array.from({ length: 50 }, generateApiKey)
    let finish = () => {}

    lookup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([access])
        }),
    )

    const all = Promise.all([first!, ...rest].map((key) => keys.find(key)))

    expect(lookup).toHaveBeenCalledTimes(1)
    finish()
    expect(await all).toEqual(Array.from({ length: 50 }, () => access))
    expect(lookup.mock.calls).toEqual([[[first]], [rest]])
  })

  it("refuses more than 10000 waiting lookups", async () => {
    const keys = createKeyStore(lookup, clock)
    let finish = () => {}

    lookup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([access])
        }),
    )

    // One is being looked up, and 10000 wait.
    const taken = Array.from({ length: 10_001 }, () =>
      keys.find(generateApiKey()),
    )

    await expect(keys.find(generateApiKey())).rejects.toThrow(
      "Too many key lookups",
    )
    finish()
    expect(await Promise.all(taken)).toHaveLength(10_001)
    expect(await keys.find(generateApiKey())).toEqual(access)
  })

  it("goes on to the waiting keys when a query fails", async () => {
    const keys = createKeyStore(lookup, clock)
    const outage = new Error("down")

    lookup.mockRejectedValueOnce(outage)

    const results = await Promise.allSettled([
      keys.find(generateApiKey()),
      keys.find(generateApiKey()),
    ])

    expect(results).toEqual([
      { status: "rejected", reason: outage },
      { status: "fulfilled", value: access },
    ])
  })

  it("looks a key up again after a shared lookup failed", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()
    const outage = new Error("down")

    lookup.mockRejectedValueOnce(outage)

    const results = await Promise.allSettled([keys.find(key), keys.find(key)])

    expect(results).toEqual([
      { status: "rejected", reason: outage },
      { status: "rejected", reason: outage },
    ])
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(await keys.find(key)).toEqual(access)
  })

  it("does not let unknown keys push out found ones", async () => {
    const keys = createKeyStore(lookup, clock)
    const key = generateApiKey()

    await keys.find(key)
    lookup.mockImplementation(answer())
    for (let i = 0; i < 1_001; i++) await keys.find(generateApiKey())
    lookup.mockClear()

    expect(await keys.find(key)).toEqual(access)
    expect(lookup).not.toHaveBeenCalled()
  })

  it("answers from memory during an outage and throws for other keys", async () => {
    const keys = createKeyStore(lookup, clock)
    const [found, unknown, other] = [
      generateApiKey(),
      generateApiKey(),
      generateApiKey(),
    ]

    await keys.find(found)
    lookup.mockImplementationOnce(answer())
    await keys.find(unknown)

    const outage = new Error("down")
    lookup.mockRejectedValue(outage)
    expect(await keys.find(found)).toEqual(access)
    expect(await keys.find(unknown)).toBeUndefined()
    await expect(keys.find(other)).rejects.toBe(outage)

    // A failed lookup is not remembered, and an expired entry is not used.
    now += 10_000
    await expect(keys.find(unknown)).rejects.toBe(outage)
    now += 50_000
    await expect(keys.find(found)).rejects.toBe(outage)
    lookup.mockImplementation(answer(access))
    expect(await keys.find(other)).toEqual(access)
  })
})

describe.skipIf(!process.env["DATABASE_URL"])("keys in Postgres", () => {
  it("refuses a revoked key within 60 seconds", async () => {
    const temp = await withTempDatabase()
    const db = createDb(temp.url)
    let now = 0

    try {
      const keys = createKeyStore((keys) => findApiKeys(db, keys), {
        now: () => now,
      })
      const { id, key } = await createApiKey(db, {
        project: "shop",
        environment: "production",
        name: "test",
      })

      expect(await keys.find(key)).toEqual({
        projectId: expect.any(String),
        environment: "production",
      })
      await revokeApiKey(db, { id })
      now += 60_000
      expect(await keys.find(key)).toBeUndefined()
    } finally {
      await db.destroy()
      await temp.dispose()
    }
  }, 30_000)
})
