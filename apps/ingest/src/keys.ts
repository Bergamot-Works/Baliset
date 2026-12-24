import { hashApiKey } from "@baliset/db"

/** What a key gives access to. */
export interface KeyAccess {
  projectId: string
  environment: string
}

export interface KeyStore {
  /**
   * Resolves to undefined for a malformed, unknown or revoked key. Throws when
   * the answer is not remembered and Postgres is unavailable.
   */
  find(key: string): Promise<KeyAccess | undefined>
}

const KEY_FORMAT = /^bls_[A-Za-z0-9_-]{43}$/

// A revoked key keeps working for up to this long.
const FOUND = { ttlMs: 60_000, maxEntries: 10_000 }
// Kept apart from the found keys, so that junk cannot push those out.
const UNKNOWN = { ttlMs: 10_000, maxEntries: 1_000 }

/** A bounded map whose entries expire. The oldest entry makes room for a new one. */
function createCache<V>({
  ttlMs,
  maxEntries,
}: {
  ttlMs: number
  maxEntries: number
}) {
  // In the order of insertion.
  const entries = new Map<string, { value: V; since: number }>()

  return {
    get(key: string, now: number): V | undefined {
      const entry = entries.get(key)

      if (!entry) return undefined
      if (now - entry.since < ttlMs) return entry.value

      entries.delete(key)
      return undefined
    },
    set(key: string, value: V, since: number) {
      entries.delete(key)
      entries.set(key, { value, since })

      if (entries.size > maxEntries) {
        entries.delete(entries.keys().next().value!)
      }
    },
  }
}

type Lookup = (keys: string[]) => Promise<(KeyAccess | undefined)[]>

// Far more than one query's duration brings in, short of a flood.
const MAX_WAITING = 10_000

/**
 * Looks keys up with one query at a time: those that arrive during it go into the
 * next. So a flood of unknown keys takes one connection, and a real key only
 * waits for the query under way, not behind each of them.
 */
function inTurns(lookup: Lookup) {
  let waiting: {
    key: string
    resolve: (access: KeyAccess | undefined) => void
    reject: (error: unknown) => void
  }[] = []
  let querying = false

  async function query() {
    querying = true

    while (waiting.length > 0) {
      const batch = waiting
      waiting = []

      try {
        const found = await lookup(batch.map(({ key }) => key))

        batch.forEach(({ resolve }, i) => resolve(found[i]))
      } catch (error) {
        for (const { reject } of batch) reject(error)
      }
    }

    querying = false
  }

  return (key: string) =>
    new Promise<KeyAccess | undefined>((resolve, reject) => {
      if (waiting.length >= MAX_WAITING) {
        reject(new Error("Too many key lookups waiting"))
        return
      }

      waiting.push({ key, resolve, reject })
      if (!querying) void query()
    })
}

export function createKeyStore(
  lookup: Lookup,
  { now = () => performance.now() }: { now?: () => number } = {},
): KeyStore {
  const lookUpInTurn = inTurns(lookup)
  const found = createCache<KeyAccess>(FOUND)
  const unknown = createCache<true>(UNKNOWN)
  // Lookups under way, so that requests at the same time share one query.
  const pending = new Map<string, Promise<KeyAccess | undefined>>()

  async function lookUp(key: string, hash: string, since: number) {
    const access = await lookUpInTurn(key)

    if (access) found.set(hash, access, since)
    else unknown.set(hash, true, since)

    return access
  }

  return {
    async find(key) {
      if (!KEY_FORMAT.test(key)) return undefined

      // Keys are secrets: only their hashes stay in memory.
      const hash = hashApiKey(key)
      // Before the lookup, so that a revocation during it is not missed for longer.
      const since = now()
      const remembered = found.get(hash, since)

      if (remembered) return remembered
      if (unknown.get(hash, since)) return undefined

      let result = pending.get(hash)

      if (!result) {
        result = lookUp(key, hash, since).finally(() => pending.delete(hash))
        pending.set(hash, result)
      }

      return result
    },
  }
}
