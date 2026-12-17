import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import type { GeneratorParams } from "./generator"
import type { MergeState } from "./runner"

import { CANDIDATE_NAMES, type CandidateName } from "./candidates"
import { assertBenchDatabase } from "./loader"
import { READ_MODES, type ReadMode } from "./queries"

export const COMMANDS = ["generate-and-load", "run", "all", "clean"] as const
export type Command = (typeof COMMANDS)[number]

export const DEFAULT_OUT_DIR = fileURLToPath(new URL("./out", import.meta.url))

export interface CliConfig {
  command: Command
  url: string | undefined
  out: string
  database: string
  modes: ReadMode[]
  candidates: CandidateName[]
  states: MergeState[]
  warmRuns: number
  queryTimeoutSeconds: number
  insertConcurrency: number
  orderSeed: string
  dropAfter: boolean
  params: Partial<GeneratorParams>
}

function list<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  what: string,
): T[] {
  if (value === undefined) return [...allowed]
  return value.split(",").map((item) => {
    const found = allowed.find((a) => a === item.trim())
    if (!found) {
      throw new Error(`Unknown ${what} "${item}"; use ${allowed.join(", ")}`)
    }
    return found
  })
}

function num(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  const n = Number(value.replaceAll("_", ""))
  if (!Number.isFinite(n) || n < 0)
    throw new Error(`--${name} must be a number`)
  return n
}

export function parseCli(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliConfig {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      rows: { type: "string" },
      seed: { type: "string" },
      out: { type: "string" },
      database: { type: "string" },
      url: { type: "string" },
      modes: { type: "string" },
      candidates: { type: "string" },
      states: { type: "string" },
      "warm-runs": { type: "string" },
      "query-timeout": { type: "string" },
      "insert-concurrency": { type: "string" },
      "order-seed": { type: "string" },
      "drop-after": { type: "boolean" },
      projects: { type: "string" },
      environments: { type: "string" },
      "event-names": { type: "string" },
      users: { type: "string" },
      days: { type: "string" },
      "start-date": { type: "string" },
      "link-density": { type: "string" },
      "retry-share": { type: "string" },
      "funnel-share": { type: "string" },
      "returning-share": { type: "string" },
      "batch-size": { type: "string" },
    },
  })
  const [first] = positionals
  const command = first ?? "all"
  if (!COMMANDS.some((c) => c === command)) {
    throw new Error(`Usage: run.ts <${COMMANDS.join("|")}> [options]`)
  }
  const database = values.database ?? "baliset_bench"
  assertBenchDatabase(database)
  const params: Partial<GeneratorParams> = {}
  const set = <K extends keyof GeneratorParams>(
    key: K,
    value: GeneratorParams[K] | undefined,
  ) => {
    if (value !== undefined) params[key] = value
  }
  set("rows", num(values.rows, "rows"))
  set("seed", num(values.seed, "seed"))
  set("projects", num(values.projects, "projects"))
  set("environments", num(values.environments, "environments"))
  set("eventNames", num(values["event-names"], "event-names"))
  set("users", num(values.users, "users"))
  set("days", num(values.days, "days"))
  set("startDate", values["start-date"])
  set("linkDensity", num(values["link-density"], "link-density"))
  set("retryShare", num(values["retry-share"], "retry-share"))
  set("funnelShare", num(values["funnel-share"], "funnel-share"))
  set("returningShare", num(values["returning-share"], "returning-share"))
  set("batchSize", num(values["batch-size"], "batch-size"))
  return {
    command: command as Command,
    url: values.url ?? env["CLICKHOUSE_URL"],
    out: values.out ?? DEFAULT_OUT_DIR,
    database,
    modes: list(values.modes, READ_MODES, "mode"),
    candidates: list(values.candidates, CANDIDATE_NAMES, "candidate"),
    states: list(values.states, ["unmerged", "settled"] as const, "state"),
    warmRuns: num(values["warm-runs"], "warm-runs") ?? 3,
    insertConcurrency: Math.max(
      1,
      num(values["insert-concurrency"], "insert-concurrency") ?? 1,
    ),
    orderSeed: values["order-seed"] ?? "",
    queryTimeoutSeconds: num(values["query-timeout"], "query-timeout") ?? 600,
    dropAfter: values["drop-after"] ?? false,
    params,
  }
}
