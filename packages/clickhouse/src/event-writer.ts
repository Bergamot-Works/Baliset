import type { ClickHouseClient, ClickHouseSettings } from "@clickhouse/client"

import type { StoredEvent } from "@baliset/schema"

/** One row of the events table (see sql/0001_events.sql), as inserted. */
export interface EventRow {
  project_id: string
  environment: string
  event_id: string
  event_name: string
  /** DateTime64 text in UTC, for example `2026-12-10 10:00:00.000`. */
  timestamp: string
  received_at: string
  distinct_id: string
  /** Empty means absent, like session_id. */
  anonymous_id: string
  session_id: string
  properties: Record<string, unknown>
  user_properties: Record<string, unknown>
  groups: Record<string, string>
  context: Record<string, unknown>
  /** 0 means unplanned. */
  plan_version: number
}

export interface EventWriter {
  /**
   * Stores the events and returns the positions of those that ClickHouse
   * refused, in ascending order. Throws an EventWriteError when the outcome is
   * unknown: the same events can then be written again, duplicates collapse.
   */
  write(events: readonly StoredEvent[]): Promise<number[]>
}

/**
 * Safe to log: the message is fixed and there is no cause, because ClickHouse
 * quotes the refused row in its messages.
 */
export class EventWriteError extends Error {
  override name = "EventWriteError"

  constructor(
    message: string,
    /** The ClickHouse or network error code, or DEADLINE_EXCEEDED. */
    readonly code: string | undefined,
  ) {
    super(message)
  }
}

const INCORRECT_DATA = "117"

const VALUE_SETTINGS: ClickHouseSettings = {
  // Keeps the key `a.b` apart from `a: { b }` by storing it as the path `a%2Eb`.
  // So a key that already contains %2E would become a dotted key: ingest rejects
  // such keys, and that rule has to stay for as long as this setting does.
  // Reading JSON back needs the setting too.
  json_type_escape_dots_in_keys: 1,
  // Strings and booleans are stored as they are, not converted.
  input_format_try_infer_dates: 0,
  input_format_try_infer_datetimes: 0,
  input_format_json_read_bools_as_numbers: 0,
  input_format_json_read_bools_as_strings: 0,
}

// The server groups small inserts into larger parts; the call still waits until
// the rows are written.
const ASYNC: ClickHouseSettings = {
  ...VALUE_SETTINGS,
  async_insert: 1,
  wait_for_async_insert: 1,
}

// Makes a refusal name the row of this insert.
const DIAGNOSTIC: ClickHouseSettings = {
  ...VALUE_SETTINGS,
  async_insert: 0,
  input_format_parallel_parsing: 0,
}

const dateTime64 = (iso: string) => iso.replace("T", " ").replace("Z", "")

export function toRow(event: StoredEvent): EventRow {
  return {
    project_id: event.project_id,
    environment: event.environment,
    event_id: event.event_id,
    event_name: event.event_name,
    timestamp: dateTime64(event.timestamp),
    received_at: dateTime64(event.received_at),
    distinct_id: event.distinct_id,
    anonymous_id: event.anonymous_id ?? "",
    session_id: event.session_id ?? "",
    properties: event.properties,
    user_properties: event.user_properties ?? {},
    groups: event.groups ?? {},
    context: event.context,
    plan_version: event.plan_version ?? 0,
  }
}

// The message quotes the refused row, whose data can contain the same text, so
// only the last match can be ClickHouse's own.
function refusedRow(message: string): number | undefined {
  const last = [...message.matchAll(/\(at row (\d+)\)/g)].at(-1)
  return last && Number(last[1]) - 1
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const { code } = error as { code?: unknown }
  return typeof code === "string" ? code : undefined
}

export function createEventWriter(
  client: ClickHouseClient,
  {
    timeoutMs = 6_000,
  }: {
    /** Limit for one write in total, including the rounds after a refusal. */
    timeoutMs?: number
  } = {},
): EventWriter {
  // Returns the message of a refusal (code 117), or undefined once stored.
  async function insert(
    values: EventRow[],
    settings: ClickHouseSettings,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      // The client only listens for a later abort, not for one that happened.
      signal.throwIfAborted()
      await client.insert({
        table: "events",
        values,
        format: "JSONEachRow",
        clickhouse_settings: settings,
        abort_signal: signal,
      })
      return undefined
    } catch (error) {
      if (signal.aborted) {
        // A batch that is still being settled reports the refusal behind it.
        throw settings === DIAGNOSTIC
          ? new EventWriteError(
              "Refused events not settled in time",
              INCORRECT_DATA,
            )
          : new EventWriteError("Event insert timed out", "DEADLINE_EXCEEDED")
      }
      const code = errorCode(error)
      if (code === INCORRECT_DATA) return (error as Error).message
      throw new EventWriteError("Event insert failed", code)
    }
  }

  return {
    async write(events) {
      if (events.length === 0) return []
      const signal = AbortSignal.timeout(timeoutMs)
      const pending = events.map((event, position) => ({
        position,
        row: toRow(event),
      }))
      const rows = () => pending.map(({ row }) => row)
      const refused: number[] = []

      if ((await insert(rows(), ASYNC, signal)) === undefined) return refused

      // Each round removes one event, and only after ClickHouse refused it on
      // its own: the row number alone could come from quoted data.
      while (pending.length > 0) {
        const message = await insert(rows(), DIAGNOSTIC, signal)
        if (message === undefined) break
        const index = refusedRow(message)
        const named = index === undefined ? undefined : pending[index]
        if (
          !named ||
          (await insert([named.row], DIAGNOSTIC, signal)) === undefined
        ) {
          throw new EventWriteError(
            "Refused event could not be identified",
            INCORRECT_DATA,
          )
        }
        pending.splice(pending.indexOf(named), 1)
        refused.push(named.position)
      }
      return refused.sort((a, b) => a - b)
    },
  }
}
