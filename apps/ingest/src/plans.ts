import { z } from "zod"

import {
  compilePlan,
  type PlanMatcher,
  PlanSnapshot,
  ProjectSettings,
} from "@baliset/schema"

const policy = z.strictObject({
  settings: ProjectSettings,
  snapshot: PlanSnapshot.nullable(),
})

export interface PlanStore {
  find(projectId: string): Promise<PlanMatcher>
}

type Lookup = (projectId: string) => Promise<unknown>

export class PlanLookupError extends Error {
  override name = "PlanLookupError"

  constructor(
    readonly code: "lookup_failed" | "invalid_snapshot" | "oversized_snapshot",
  ) {
    super(code)
  }
}

const FOUND_TTL_MS = 60_000
const NEGATIVE_TTL_MS = 5_000
const MAX_ENTRIES = 10_000
const MAX_BYTES = 64 * 1024 * 1024

interface Entry {
  value: PlanMatcher
  since: number
  bytes: number
}

function createCache(
  now: () => number,
  {
    ttlMs,
    maxEntries,
    maxBytes,
  }: { ttlMs: number; maxEntries: number; maxBytes: number },
) {
  const entries = new Map<string, Entry>()
  let bytes = 0

  return {
    get(projectId: string): Entry | undefined {
      const entry = entries.get(projectId)
      if (!entry) return undefined
      if (now() - entry.since < ttlMs) return entry

      entries.delete(projectId)
      bytes -= entry.bytes
      return undefined
    },
    set(projectId: string, data: z.infer<typeof policy>, since: number) {
      const entryBytes = Buffer.byteLength(JSON.stringify(data))
      if (entryBytes > maxBytes) {
        throw new PlanLookupError("oversized_snapshot")
      }

      const value = compilePlan(data.settings, data.snapshot)
      const existing = entries.get(projectId)
      if (existing) {
        entries.delete(projectId)
        bytes -= existing.bytes
      }

      while (bytes + entryBytes > maxBytes && entries.size > 0) {
        const oldest = entries.keys().next().value
        if (typeof oldest !== "string") break
        const removed = entries.get(oldest)!
        entries.delete(oldest)
        bytes -= removed.bytes
      }

      entries.set(projectId, { value, since, bytes: entryBytes })
      bytes += entryBytes

      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (typeof oldest !== "string") break
        const removed = entries.get(oldest)!
        entries.delete(oldest)
        bytes -= removed.bytes
      }
      return value
    },
  }
}

/** Caches published plans in memory and shares concurrent lookups per project. */
export function createPlanStore(
  lookup: Lookup,
  {
    now = () => performance.now(),
    ttlMs = FOUND_TTL_MS,
    negativeTtlMs = NEGATIVE_TTL_MS,
    maxEntries = MAX_ENTRIES,
    maxBytes = MAX_BYTES,
  }: {
    now?: () => number
    ttlMs?: number
    negativeTtlMs?: number
    maxEntries?: number
    maxBytes?: number
  } = {},
): PlanStore {
  const cache = createCache(now, { ttlMs, maxEntries, maxBytes })
  const negative = new Map<string, number>()
  const pending = new Map<string, Promise<PlanMatcher>>()

  function setNegative(projectId: string) {
    negative.delete(projectId)
    negative.set(projectId, now())

    for (const [failedProject, failedAt] of negative) {
      if (now() - failedAt >= negativeTtlMs) negative.delete(failedProject)
    }

    while (negative.size > maxEntries) {
      const oldest = negative.keys().next().value
      if (typeof oldest !== "string") break
      negative.delete(oldest)
    }
  }

  async function refresh(projectId: string): Promise<PlanMatcher> {
    const since = now()
    let raw: unknown
    try {
      raw = await lookup(projectId)
    } catch {
      throw new PlanLookupError("lookup_failed")
    }

    const parsed = policy.safeParse(raw)
    if (!parsed.success) throw new PlanLookupError("invalid_snapshot")

    try {
      return cache.set(projectId, parsed.data, since)
    } catch (error) {
      if (error instanceof PlanLookupError) throw error
      throw new PlanLookupError("lookup_failed")
    }
  }

  return {
    find(projectId) {
      const remembered = cache.get(projectId)
      if (remembered) return Promise.resolve(remembered.value)

      const failedAt = negative.get(projectId)
      if (failedAt !== undefined && now() - failedAt < negativeTtlMs) {
        return Promise.reject(new PlanLookupError("lookup_failed"))
      }
      negative.delete(projectId)

      let result = pending.get(projectId)
      if (!result) {
        result = refresh(projectId)
          .catch((error) => {
            setNegative(projectId)
            throw error
          })
          .finally(() => pending.delete(projectId))
        pending.set(projectId, result)
      }

      return result
    },
  }
}
