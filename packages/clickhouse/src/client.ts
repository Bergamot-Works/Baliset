import { type ClickHouseClient, createClient } from "@clickhouse/client"

// The client parses credentials and the database from the URL itself:
// http://user:password@host:8123[/database]
export function createClickHouse(url: string): ClickHouseClient {
  return createClient({ url })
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
