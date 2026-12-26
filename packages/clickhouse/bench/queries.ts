import type { BenchTargets } from "./generator"

import { q } from "./candidates"

// Default read modes. final_nmp is opt-in (only measured when named in
// --modes): FINAL plus do_not_merge_across_partitions_select_final = 1.
export const READ_MODES = ["none", "final", "limit1by"] as const
export const OPT_IN_READ_MODES = ["final_nmp"] as const
export const ALL_READ_MODES = [...READ_MODES, ...OPT_IN_READ_MODES] as const
export type ReadMode = (typeof ALL_READ_MODES)[number]

export const IDENTITY_FORMS = ["join", "any_join", "dict"] as const
export type JoinForm = "none" | (typeof IDENTITY_FORMS)[number]

export interface QuerySpec {
  id: string
  kind: "funnel" | "retention" | "trend"
  project: string
  /** null: no environment filter. */
  environment: string | null
  steps: string[]
  windowDays: number
  retentionDays: number
  /** Resolve events to the user through the identity mapping. */
  identity: boolean
}

export const FUNNEL_WINDOW_DAYS = 7
export const RETENTION_DAYS = 7

export function benchSpecs(targets: BenchTargets): QuerySpec[] {
  const base = {
    project: targets.project,
    windowDays: FUNNEL_WINDOW_DAYS,
    retentionDays: RETENTION_DAYS,
    steps: [] as string[],
  }
  const env = targets.environment
  return [
    {
      ...base,
      id: "funnel3_env",
      kind: "funnel",
      steps: targets.funnel3,
      environment: env,
      identity: false,
    },
    {
      ...base,
      id: "funnel3_allenv",
      kind: "funnel",
      steps: targets.funnel3,
      environment: null,
      identity: false,
    },
    {
      ...base,
      id: "funnel5_env",
      kind: "funnel",
      steps: targets.funnel5,
      environment: env,
      identity: false,
    },
    {
      ...base,
      id: "retention7_env",
      kind: "retention",
      environment: env,
      identity: false,
    },
    {
      ...base,
      id: "retention7_allenv",
      kind: "retention",
      environment: null,
      identity: false,
    },
    {
      ...base,
      id: "trend_env",
      kind: "trend",
      environment: env,
      identity: false,
    },
    {
      ...base,
      id: "trend_allenv",
      kind: "trend",
      environment: null,
      identity: false,
    },
    {
      ...base,
      id: "funnel3_env_identity",
      kind: "funnel",
      steps: targets.funnel3,
      environment: env,
      identity: true,
    },
    {
      ...base,
      id: "funnel5_env_identity",
      kind: "funnel",
      steps: targets.funnel5,
      environment: env,
      identity: true,
    },
  ]
}

export function joinFormsFor(spec: QuerySpec): JoinForm[] {
  return spec.identity ? [...IDENTITY_FORMS] : ["none"]
}

export interface SqlContext {
  database: string
  table: string
  mode: ReadMode
  /** Sort key expressions of the table, used as the LIMIT 1 BY key. */
  dedupeKey: readonly string[]
  joinForm: JoinForm
}

export function lit(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
}

function filters(spec: QuerySpec, prefix: string): string {
  const parts = [`${prefix}project_id = ${lit(spec.project)}`]
  if (spec.environment !== null) {
    parts.push(`${prefix}environment = ${lit(spec.environment)}`)
  }
  if (spec.kind === "funnel") {
    parts.push(
      `${prefix}event_name IN (${spec.steps.map((s) => lit(s)).join(", ")})`,
    )
  }
  return parts.join(" AND ")
}

function columns(spec: QuerySpec): string[] {
  const cols = ["project_id"]
  // The identity join needs it, whether or not it is filtered on.
  if (spec.environment !== null || spec.identity) cols.push("environment")
  if (spec.kind === "retention") cols.push("distinct_id", "timestamp")
  if (spec.kind === "funnel")
    cols.push("distinct_id", "timestamp", "event_name")
  if (spec.kind === "trend") cols.push("event_name")
  return cols
}

// The three read-dedupe modes. LIMIT 1 BY keeps the row with the latest
// received_at per sort key; the filter is repeated inside because it only
// uses retry-invariant key columns, so it cannot change which row wins.
function source(spec: QuerySpec, ctx: SqlContext): string {
  const table = `${q(ctx.database)}.${q(ctx.table)}`
  switch (ctx.mode) {
    case "none":
      return `${table} AS e`
    case "final":
    case "final_nmp":
      return `${table} AS e FINAL`
    case "limit1by":
      return `(SELECT ${columns(spec).join(", ")} FROM ${table} WHERE ${filters(spec, "")} ORDER BY received_at DESC LIMIT 1 BY ${ctx.dedupeKey.join(", ")}) AS e`
  }
}

function mappingSubquery(spec: QuerySpec, ctx: SqlContext): string {
  return `(SELECT environment, anonymous_id, distinct_id FROM ${q(ctx.database)}.identity_mapping_bench WHERE project_id = ${lit(spec.project)})`
}

// Events resolved to a user id. Anonymous events carry distinct_id =
// anonymous_id, so the mapping is looked up by the event's distinct_id; known
// events do not match and keep their own distinct_id. join_use_nulls = 1 makes
// the unmatched side NULL (not ''), so coalesce falls back correctly.
function funnelInner(spec: QuerySpec, ctx: SqlContext): string {
  const from = source(spec, ctx)
  const where = filters(spec, "e.")
  const ts = "toDateTime(e.timestamp) AS ts, e.event_name AS event_name"
  if (!spec.identity || ctx.joinForm === "none") {
    return `SELECT e.distinct_id AS uid, ${ts} FROM ${from} WHERE ${where}`
  }
  if (ctx.joinForm === "dict") {
    return `SELECT dictGetOrDefault(${lit(`${ctx.database}.identity_dict`)}, 'distinct_id', tuple(e.project_id, e.environment, e.distinct_id), e.distinct_id) AS uid, ${ts} FROM ${from} WHERE ${where}`
  }
  const join = ctx.joinForm === "any_join" ? "ANY LEFT JOIN" : "LEFT JOIN"
  return `SELECT coalesce(m.distinct_id, e.distinct_id) AS uid, ${ts} FROM ${from} ${join} ${mappingSubquery(spec, ctx)} AS m ON e.environment = m.environment AND e.distinct_id = m.anonymous_id WHERE ${where}`
}

// final_nmp stops FINAL from merging rows across partitions. That is safe
// here: duplicates share the full sort key, so they share toDate(timestamp)
// and therefore the same month (the partition key is toYYYYMM(timestamp)),
// which means duplicates never span partitions.
export const FINAL_NMP_SETTING =
  "do_not_merge_across_partitions_select_final = 1"

export function buildSql(spec: QuerySpec, ctx: SqlContext): string {
  const parts: string[] = []
  if (spec.identity && ctx.joinForm !== "none") {
    parts.push("join_use_nulls = 1")
  }
  if (ctx.mode === "final_nmp") parts.push(FINAL_NMP_SETTING)
  const settings = parts.length ? ` SETTINGS ${parts.join(", ")}` : ""
  switch (spec.kind) {
    case "funnel": {
      const conds = spec.steps.map((s) => `event_name = ${lit(s)}`).join(", ")
      const window = spec.windowDays * 86400
      return `SELECT level, count() AS users FROM (SELECT uid, windowFunnel(${window})(ts, ${conds}) AS level FROM (${funnelInner(spec, ctx)}) GROUP BY uid) GROUP BY level ORDER BY level${settings}`
    }
    case "retention": {
      // retention() needs per-row conditions relative to each user's own first
      // day; the equivalent used here collects each user's active days and
      // tests cohort + k directly.
      const days = spec.retentionDays + 1
      return `SELECT cohort, sumForEach(arrayMap(k -> toUInt8(has(days, cohort + k)), range(${days}))) AS retained FROM (SELECT uid, min(d) AS cohort, groupUniqArray(d) AS days FROM (SELECT e.distinct_id AS uid, toDate(e.timestamp) AS d FROM ${source(spec, ctx)} WHERE ${filters(spec, "e.")}) GROUP BY uid) GROUP BY cohort ORDER BY cohort${settings}`
    }
    case "trend":
      return `SELECT e.event_name AS event_name, count() AS events FROM ${source(spec, ctx)} WHERE ${filters(spec, "e.")} GROUP BY event_name ORDER BY event_name${settings}`
  }
}

// ---- canonical results ----------------------------------------------------

export interface RetentionRow {
  cohort: string
  retained: number[]
}
export interface TrendRow {
  event_name: string
  events: number
}
// Funnel: users who reached at least step k, for k = 1..steps.
export type QueryResult = number[] | RetentionRow[] | TrendRow[]

export function normalize(
  spec: QuerySpec,
  rows: Record<string, unknown>[],
): QueryResult {
  switch (spec.kind) {
    case "funnel": {
      const reached = spec.steps.map(() => 0)
      for (const r of rows) {
        const level = Number(r["level"])
        const users = Number(r["users"])
        for (let k = 0; k < Math.min(level, reached.length); k++) {
          reached[k] = (reached[k] ?? 0) + users
        }
      }
      return reached
    }
    case "retention":
      return rows.map((r) => ({
        cohort: String(r["cohort"]),
        retained: (r["retained"] as (string | number)[]).map(Number),
      }))
    case "trend":
      return rows.map((r) => ({
        event_name: String(r["event_name"]),
        events: Number(r["events"]),
      }))
  }
}

export function sameResult(a: QueryResult, b: QueryResult): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
