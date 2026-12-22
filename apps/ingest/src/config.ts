import { z } from "zod"

const Env = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().min(1).max(65535))
    .default(3001),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  CLICKHOUSE_URL: z.url({ protocol: /^https?$/ }),
})

const expected: Record<keyof z.input<typeof Env>, string> = {
  HOST: "a non-empty string",
  PORT: "an integer from 1 to 65535",
  LOG_LEVEL: `one of ${Env.shape.LOG_LEVEL.unwrap().options.join(", ")}`,
  DATABASE_URL: "a postgres:// URL",
  CLICKHOUSE_URL: "an http:// or https:// URL",
}

export interface Config {
  clickhouseUrl: string
  databaseUrl: string
  host: string
  logLevel: z.output<typeof Env>["LOG_LEVEL"]
  port: number
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = Env.safeParse(env)

  if (!result.success) {
    // Built from the variable names only, so a rejected value is never echoed.
    const names = new Set(
      result.error.issues.map(
        (issue) => issue.path[0] as keyof typeof expected,
      ),
    )
    const problems = [...names].map(
      (name) => `${name} must be ${expected[name]}`,
    )

    throw new Error(`Invalid configuration: ${problems.join("; ")}`)
  }

  const { CLICKHOUSE_URL, DATABASE_URL, HOST, LOG_LEVEL, PORT } = result.data

  return {
    clickhouseUrl: CLICKHOUSE_URL,
    databaseUrl: DATABASE_URL,
    host: HOST,
    logLevel: LOG_LEVEL,
    port: PORT,
  }
}
