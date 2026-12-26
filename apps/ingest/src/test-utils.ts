import { spawn } from "node:child_process"
import { once } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer as createHttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { migrationNames, TABLE_NAMES } from "@baliset/clickhouse"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

/** Stores that refuse every connection. Tests that need real ones say so. */
export const UNREACHABLE_STORES = {
  CLICKHOUSE_URL: "http://127.0.0.1:1",
  DATABASE_URL: "postgres://127.0.0.1:1/baliset",
}

export interface LogLine {
  [key: string]: unknown
  msg?: string
}

/** A port that was free a moment ago, for PORT, which does not accept 0. */
export async function freePort() {
  const server = createServer().listen(0, "127.0.0.1")

  await once(server, "listening")

  const { port } = server.address() as AddressInfo

  server.close()
  await once(server, "close")

  return String(port)
}

/**
 * A ClickHouse that says it has every migration, and leaves each insert to
 * `insert`.
 */
export async function stubClickHouse(
  insert: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const server = createHttpServer((request, response) => {
    let body = ""

    request.setEncoding("utf8").on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      if (!body.includes("FROM schema_migrations")) {
        insert(request, response)
        return
      }

      response.end(
        [...migrationNames(), ...TABLE_NAMES]
          .map((name) => `${JSON.stringify({ name })}\n`)
          .join(""),
      )
    })
  }).listen(0, "127.0.0.1")

  await once(server, "listening")

  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

/**
 * Runs a TypeScript entry in its own process. `preload` is JavaScript that runs
 * before the entry.
 */
export function startEntry(
  entry: string,
  options: { env?: Record<string, string>; preload?: string } = {},
) {
  const preload = options.preload
    ? [
        "--import",
        `data:text/javascript,${encodeURIComponent(options.preload)}`,
      ]
    : []

  return startNode(["--import", "tsx", ...preload, entry], {
    cwd: projectRoot,
    env: options.env,
  })
}

/**
 * Runs Node in its own process, because pino writes to file descriptor 1
 * directly and cannot be captured inside the test process.
 */
export function startNode(
  args: string[],
  options: { cwd: string; env?: Record<string, string> },
) {
  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: { ...process.env, ...UNREACHABLE_STORES, ...options.env },
  })
  let stdout = ""
  let stderr = ""

  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))

  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code))
  })

  const lines = () =>
    stdout
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as LogLine)

  async function waitForLine(matches: (line: LogLine) => boolean, from = 0) {
    const deadline = Date.now() + 15_000

    while (Date.now() < deadline) {
      const line = lines().slice(from).find(matches)

      if (line) return line

      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    throw new Error(`Log line not found in: ${stdout}${stderr}`)
  }

  return { child, exited, lines, output: () => stdout + stderr, waitForLine }
}
