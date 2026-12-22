import {
  type ClickHouseClient,
  ClickHouseLogLevel,
  createClient,
  type Logger,
} from "@clickhouse/client"

export interface ClickHouseOptions {
  /** Longest wait for one request. Default: the client's own, 30 seconds. */
  requestTimeoutMs?: number
  /**
   * Whether the client may print warnings and errors, which can contain the
   * inserted data and the host. Default: true.
   */
  logging?: boolean
}

// A level alone is not enough: `log_level` in the URL overrides it.
class SilentLogger implements Logger {
  trace() {}
  debug() {}
  info() {}
  warn() {}
  error() {}
}

// The client parses credentials and the database from the URL itself:
// http://user:password@host:8123[/database]
export function createClickHouse(
  url: string,
  { requestTimeoutMs, logging = true }: ClickHouseOptions = {},
): ClickHouseClient {
  return createClient({
    url,
    request_timeout: requestTimeoutMs,
    ...(!logging && {
      log: { level: ClickHouseLogLevel.OFF, LoggerClass: SilentLogger },
    }),
  })
}

export function requireClickHouseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const url = env["CLICKHOUSE_URL"]
  if (!url) throw new Error("CLICKHOUSE_URL is not set")
  return url
}

// Safe to print: the userinfo (credentials) is replaced.
export function redactUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.username || parsed.password) {
    parsed.username = "***"
    parsed.password = ""
  }
  return parsed.toString()
}
