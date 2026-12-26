import type { FastifyBaseLogger } from "fastify"

// For all that one store is asked, which can be more than one query.
const CHECK_TIMEOUT_MS = 2_000
// How old the answer behind the open gate may get.
const RECHECK_MS = 5_000
// How often a closed gate asks, so that batches do not keep the stores busy.
const CLOSED_RECHECK_MS = 1_000

/** Whether a store has every migration applied. Throws when it cannot answer. */
export type StoreCheck = (signal: AbortSignal) => Promise<boolean>

export interface Readiness {
  /** Asks every store now. */
  check(): Promise<boolean>
  /**
   * Whether batches can be taken: a check has passed, and no store has said since
   * that something is missing. A store that cannot answer does not close it.
   * Asks now if the last check is 5 seconds old, or 1 second while closed.
   */
  isOpen(): Promise<boolean>
}

export function createReadiness(
  stores: Record<string, StoreCheck>,
  log: Pick<FastifyBaseLogger, "warn">,
  { now = () => performance.now() }: { now?: () => number } = {},
): Readiness {
  let open = false
  let checkedAt = -Infinity
  let running: Promise<boolean> | undefined

  // Undefined when the store cannot answer.
  async function ask(store: string, check: StoreCheck) {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
    // Not every check can be stopped, so it is no longer waited for.
    const expired = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason))
    })

    try {
      if (await Promise.race([check(signal), expired])) return true

      log.warn({ store }, "store migrations not applied")

      return false
    } catch (error) {
      // The code only: a message can name hosts.
      const { code } = error as { code?: unknown }

      log.warn(
        {
          store,
          code: signal.aborted
            ? "DEADLINE_EXCEEDED"
            : typeof code === "string"
              ? code
              : undefined,
        },
        "store not ready",
      )

      return undefined
    }
  }

  // Requests that come while a check is under way share it.
  function check() {
    running ??= Promise.all(
      Object.entries(stores).map(([store, check]) => ask(store, check)),
    )
      .then((answers) => {
        const ready = answers.every(Boolean)

        if (ready) open = true
        else if (answers.includes(false)) open = false
        checkedAt = now()

        return ready
      })
      .finally(() => {
        running = undefined
      })

    return running
  }

  async function isOpen() {
    const maxAge = open ? RECHECK_MS : CLOSED_RECHECK_MS

    // A check under way is waited for.
    if (running || now() - checkedAt >= maxAge) await check()

    return open
  }

  return { check, isOpen }
}
