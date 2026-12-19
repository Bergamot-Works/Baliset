import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import type { GeneratorParams } from "./generator"
import type { MergeState } from "./runner"

import { isLocalHost } from "../src/reset-guard"
import {
  ALL_CANDIDATE_NAMES,
  CANDIDATE_NAMES,
  type CandidateName,
  TRUTH_TABLE,
} from "./candidates"
import { assertBenchDatabase } from "./loader"
import { ALL_READ_MODES, READ_MODES, type ReadMode } from "./queries"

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
  queryMaxMemoryBytes: number
  help: boolean
  allowNonLocal: boolean
  dropAfter: boolean
  params: Partial<GeneratorParams>
}

function list<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  what: string,
  defaults: readonly T[] = allowed,
): T[] {
  if (value === undefined) return [...defaults]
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

export const USAGE = `Usage: run.ts [generate-and-load|run|all|clean] [options]

Options: --rows --seed --database --url --out --modes --candidates --states
  --warm-runs --query-timeout (s) --query-max-memory (bytes, default 5000000000)
  --batch-size --insert-concurrency --order-seed --projects --environments
  --event-names --users --days --start-date --link-density --retry-share
  --funnel-share --returning-share --drop-after --allow-non-local --help

--modes and --candidates take comma-separated lists. Defaults:
  --modes none,final,limit1by    opt-in: final_nmp (FINAL plus
    do_not_merge_across_partitions_select_final = 1)
  --candidates events_k1,events_k2,events_k3,events_k1_nopart
    opt-in: events_k3_nopart (K3 without partitioning), events_k3_pk (K3 with
    a shorter PRIMARY KEY)
generate-and-load and all create exactly the named candidate tables (plus
events_truth, which is always built and may be named); run measures the named
ones, which must already exist in the database.

The benchmark creates and drops baliset_bench* databases, so it refuses any
host other than localhost, 127.0.0.1 and ::1 unless --allow-non-local is given.

--drop-after drops the benchmark database only after a fully successful run,
never after a failure (so a failed run can be inspected).

Node heap: for --batch-size 1000000 or more, start with
NODE_OPTIONS=--max-old-space-size=8192; a warning is printed when the heap
limit is below 8 GiB.`

// The benchmark creates and drops databases, so a remote host needs an
// explicit --allow-non-local.
export function assertBenchHostAllowed(
  url: string,
  allowNonLocal: boolean,
): void {
  if (allowNonLocal || isLocalHost(url)) return
  throw new Error(
    `Refusing to run the benchmark against host "${new URL(url).hostname}": only localhost, 127.0.0.1 and ::1 are allowed (override with --allow-non-local)`,
  )
}

// Warning for large batches on a small Node heap, or null.
export function heapWarning(
  batchSize: number,
  heapLimit: number,
): string | null {
  if (batchSize >= 1_000_000 && heapLimit < 8 * 2 ** 30) {
    return `Warning: --batch-size ${batchSize} with a Node heap limit of ${(heapLimit / 2 ** 30).toFixed(1)} GiB; use NODE_OPTIONS=--max-old-space-size=8192`
  }
  return null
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
      "query-max-memory": { type: "string" },
      help: { type: "boolean" },
      "drop-after": { type: "boolean" },
      "allow-non-local": { type: "boolean" },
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
    modes: list(values.modes, ALL_READ_MODES, "mode", READ_MODES),
    candidates: list(
      values.candidates,
      [...ALL_CANDIDATE_NAMES, TRUTH_TABLE],
      "candidate",
      CANDIDATE_NAMES,
    ).filter((name): name is CandidateName => name !== TRUTH_TABLE),
    states: list(values.states, ["unmerged", "settled"] as const, "state"),
    warmRuns: num(values["warm-runs"], "warm-runs") ?? 3,
    insertConcurrency: Math.max(
      1,
      num(values["insert-concurrency"], "insert-concurrency") ?? 1,
    ),
    orderSeed: values["order-seed"] ?? "",
    queryMaxMemoryBytes:
      num(values["query-max-memory"], "query-max-memory") ?? 5_000_000_000,
    help: values.help ?? false,
    allowNonLocal: values["allow-non-local"] ?? false,
    queryTimeoutSeconds: num(values["query-timeout"], "query-timeout") ?? 600,
    dropAfter: values["drop-after"] ?? false,
    params,
  }
}
