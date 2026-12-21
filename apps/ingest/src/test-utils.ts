import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

export interface LogLine {
  [key: string]: unknown
  msg?: string
}

/**
 * Runs a TypeScript entry in its own process, because pino writes to file
 * descriptor 1 directly and cannot be captured inside the test process.
 * `preload` is JavaScript that runs before the entry.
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
  const child = spawn(
    process.execPath,
    ["--import", "tsx", ...preload, entry],
    { cwd: projectRoot, env: { ...process.env, ...options.env } },
  )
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
