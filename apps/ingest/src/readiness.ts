import type { FastifyBaseLogger } from "fastify"

// For all that one store is asked, which can be more than one query.
const CHECK_TIMEOUT_MS = 2_000

/** Whether a store has every migration applied. Throws when it cannot answer. */
export type StoreCheck = (signal: AbortSignal) => Promise<boolean>

export interface Readiness {
  /** Asks every store now. */
  check(): Promise<boolean>
  /** Whether a check has passed once. Asks now if none has. */
  passedOnce(): Promise<boolean>
}

export function createReadiness(
  stores: Record<string, StoreCheck>,
  log: Pick<FastifyBaseLogger, "warn">,
): Readiness {
  let passed = false
  let running: Promise<boolean> | undefined

  async function ask(store: string, check: StoreCheck) {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
    // Not every check can be stopped, so it is no longer waited for.
    const expired = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason))
    })

    try {
      if (await Promise.race([check(signal), expired])) return true

      log.warn({ store }, "store migrations not applied")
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
    }

    return false
  }

  // Requests that come while a check is under way share it.
  function check() {
    running ??= Promise.all(
      Object.entries(stores).map(([store, check]) => ask(store, check)),
    )
      .then((answers) => {
        const ready = answers.every(Boolean)

        passed ||= ready

        return ready
      })
      .finally(() => {
        running = undefined
      })

    return running
  }

  return { check, passedOnce: async () => passed || check() }
}
