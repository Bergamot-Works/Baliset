import type { EventRow } from "../src/event-writer"
import type { QueryResult, QuerySpec, RetentionRow, TrendRow } from "./queries"

import {
  generateBatches,
  type GeneratorParams,
  type LinkRow,
} from "./generator"

// Independent ground truth: computed in TypeScript straight from the generated
// stream, sharing no logic with the ClickHouse queries. Only for small scale.

export interface OracleData {
  events: EventRow[]
  links: LinkRow[]
}

// Unique events only (retries are duplicates of these).
export function collectOracleData(params: GeneratorParams): OracleData {
  const data: OracleData = { events: [], links: [] }
  for (const batch of generateBatches(params)) {
    if (batch.kind === "events") data.events.push(...batch.rows)
    else if (batch.kind === "links") data.links.push(...batch.rows)
  }
  return data
}

function inScope(e: EventRow, spec: QuerySpec): boolean {
  return (
    e.project_id === spec.project &&
    (spec.environment === null || e.environment === spec.environment)
  )
}

// Seconds since epoch, fractional part dropped (like toDateTime).
function seconds(text: string): number {
  return Math.floor(Date.parse(`${text.replace(" ", "T")}Z`) / 1000)
}

function dayNumber(text: string): number {
  return Math.floor(Date.parse(`${text.slice(0, 10)}T00:00:00Z`) / 86_400_000)
}

function dayText(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10)
}

// First link wins (earliest first_linked_at, ties to the smaller distinct_id)
// per (project, environment, anonymous_id), as in sql/0005_identity_mapping_view.sql.
function resolver(links: LinkRow[]): (e: EventRow) => string {
  const winners = new Map<string, LinkRow>()
  for (const l of links) {
    const key = JSON.stringify([l.project_id, l.environment, l.anonymous_id])
    const cur = winners.get(key)
    if (
      !cur ||
      l.first_linked_at < cur.first_linked_at ||
      (l.first_linked_at === cur.first_linked_at &&
        l.distinct_id < cur.distinct_id)
    )
      winners.set(key, l)
  }
  return (e) =>
    winners.get(JSON.stringify([e.project_id, e.environment, e.distinct_id]))
      ?.distinct_id ?? e.distinct_id
}

function funnel(data: OracleData, spec: QuerySpec): number[] {
  const resolve = spec.identity
    ? resolver(data.links)
    : (e: EventRow) => e.distinct_id
  const window = spec.windowDays * 86400
  const byUser = new Map<string, { ts: number; name: string }[]>()
  for (const e of data.events) {
    if (!inScope(e, spec) || !spec.steps.includes(e.event_name)) continue
    const uid = resolve(e)
    const list = byUser.get(uid) ?? []
    list.push({ ts: seconds(e.timestamp), name: e.event_name })
    byUser.set(uid, list)
  }
  const reached = spec.steps.map(() => 0)
  for (const list of byUser.values()) {
    list.sort((a, b) => a.ts - b.ts)
    let best = 0
    list.forEach((start, i) => {
      if (start.name !== spec.steps[0]) return
      let level = 1
      for (let j = i + 1; j < list.length && level < spec.steps.length; j++) {
        const next = list[j]
        if (!next || next.ts - start.ts > window) break
        if (next.name === spec.steps[level]) level++
      }
      best = Math.max(best, level)
    })
    for (let k = 0; k < best; k++) reached[k] = (reached[k] ?? 0) + 1
  }
  return reached
}

function retention(data: OracleData, spec: QuerySpec): RetentionRow[] {
  const daysByUser = new Map<string, Set<number>>()
  for (const e of data.events) {
    if (!inScope(e, spec)) continue
    const set = daysByUser.get(e.distinct_id) ?? new Set<number>()
    set.add(dayNumber(e.timestamp))
    daysByUser.set(e.distinct_id, set)
  }
  const cohorts = new Map<number, number[]>()
  for (const days of daysByUser.values()) {
    const cohort = Math.min(...days)
    const counts =
      cohorts.get(cohort) ??
      Array.from({ length: spec.retentionDays + 1 }, () => 0)
    for (let k = 0; k <= spec.retentionDays; k++) {
      if (days.has(cohort + k)) counts[k] = (counts[k] ?? 0) + 1
    }
    cohorts.set(cohort, counts)
  }
  return [...cohorts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([cohort, retained]) => ({ cohort: dayText(cohort), retained }))
}

function trend(data: OracleData, spec: QuerySpec): TrendRow[] {
  const counts = new Map<string, number>()
  for (const e of data.events) {
    if (inScope(e, spec)) {
      counts.set(e.event_name, (counts.get(e.event_name) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([event_name, events]) => ({ event_name, events }))
}

export function oracleResult(data: OracleData, spec: QuerySpec): QueryResult {
  switch (spec.kind) {
    case "funnel":
      return funnel(data, spec)
    case "retention":
      return retention(data, spec)
    case "trend":
      return trend(data, spec)
  }
}
