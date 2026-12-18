export interface ResetCheck {
  url: string
  env: Record<string, string | undefined>
  allowNonLocal?: boolean
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"])
const ALLOWED_DATABASE = /^(baliset|baliset_test_[A-Za-z0-9_]+)$/
const PLAIN_IDENTIFIER = /^[A-Za-z0-9_]+$/

export function isLocalHost(url: string): boolean {
  return LOCAL_HOSTS.has(new URL(url).hostname.replace(/^\[|\]$/g, ""))
}

export function databaseFromUrl(url: string): string {
  const path = decodeURIComponent(new URL(url).pathname.slice(1))
  return path === "" ? "default" : path
}

// Pure guard for the destructive `reset` command. NODE_ENV=production is
// always refused; allowNonLocal overrides only the database name and host
// checks.
export function assertResetAllowed({
  url,
  env,
  allowNonLocal = false,
}: ResetCheck): void {
  if (env["NODE_ENV"] === "production") {
    throw new Error('Refusing to run "reset" when NODE_ENV=production')
  }
  if (allowNonLocal) return
  const parsed = new URL(url)
  const database = databaseFromUrl(url)
  // Names that need quoting or percent-encoding could be read differently by
  // the connection and by DROP/CREATE DATABASE, so they are refused.
  if (!PLAIN_IDENTIFIER.test(database)) {
    throw new Error(
      `Refusing to reset database "${database}": the name must contain only letters, digits and underscores (override with --allow-non-local)`,
    )
  }
  if (!ALLOWED_DATABASE.test(database)) {
    throw new Error(
      `Refusing to reset database "${database}": only "baliset" and "baliset_test_*" are allowed (override with --allow-non-local)`,
    )
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to reset a database on host "${host}": only localhost, 127.0.0.1 and ::1 are allowed (override with --allow-non-local)`,
    )
  }
}
