import { describe, expect, it } from "vitest"

import {
  benchTargets,
  FUNNEL_3,
  generateBatches,
  LOGIN_EVENT,
  resolveParams,
} from "./generator"
import { collectOracleData } from "./oracle"

const small = resolveParams({
  rows: 4000,
  users: 400,
  seed: 7,
  days: 30,
  projects: 3,
  retryShare: 0.1,
  linkDensity: 0.5,
  batchSize: 1500,
})

function all(params = small) {
  const events = []
  const retries = []
  const links = []
  for (const b of generateBatches(params)) {
    if (b.kind === "events") events.push(...b.rows)
    else if (b.kind === "retries") retries.push(...b.rows)
    else links.push(...b.rows)
  }
  return { events, retries, links }
}

describe("generator", () => {
  it("is byte-identical for the same seed and differs across seeds", () => {
    expect(JSON.stringify(all())).toBe(JSON.stringify(all()))
    expect(JSON.stringify(all())).not.toBe(
      JSON.stringify(all({ ...small, seed: 8 })),
    )
  })

  it("streams in batches and produces exactly the requested unique events", () => {
    const kinds = [...generateBatches(small)]
    expect(kinds.filter((b) => b.kind === "events").length).toBeGreaterThan(1)
    const { events } = all()
    expect(events).toHaveLength(small.rows)
    expect(new Set(events.map((e) => e.event_id)).size).toBe(small.rows)
  })

  it("makes time-ordered UUIDv7-like event ids", () => {
    const { events } = all()
    for (const e of events.slice(0, 200)) {
      expect(e.event_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      const ms = Number.parseInt(
        e.event_id.replaceAll("-", "").slice(0, 12),
        16,
      )
      expect(ms).toBe(Date.parse(`${e.timestamp.replace(" ", "T")}Z`))
    }
  })

  it("resends retries with identical key fields and a later received_at", () => {
    const { events, retries } = all()
    const byId = new Map(events.map((e) => [e.event_id, e]))
    expect(retries.length / events.length).toBeGreaterThan(0.05)
    expect(retries.length / events.length).toBeLessThan(0.15)
    for (const r of retries) {
      const orig = byId.get(r.event_id)
      expect(orig).toBeDefined()
      expect(r.timestamp).toBe(orig?.timestamp)
      expect(r.event_name).toBe(orig?.event_name)
      expect(r.distinct_id).toBe(orig?.distinct_id)
      expect(r.environment).toBe(orig?.environment)
      expect(r.received_at > (orig?.received_at ?? "")).toBe(true)
    }
  })

  it("sends distinct_id = anonymous_id for anonymous events and links on login", () => {
    const { events, links } = all()
    const anonymous = events.filter(
      (e) => e.anonymous_id !== "" && e.event_name !== LOGIN_EVENT,
    )
    expect(anonymous.length).toBeGreaterThan(0)
    for (const e of anonymous) expect(e.distinct_id).toBe(e.anonymous_id)
    const logins = events.filter((e) => e.event_name === LOGIN_EVENT)
    expect(logins.length).toBe(links.length)
    for (const l of links) {
      const login = logins.find((e) => e.anonymous_id === l.anonymous_id)
      expect(login?.distinct_id).toBe(l.distinct_id)
      expect(l.distinct_id).not.toBe(l.anonymous_id)
      expect(l.first_linked_at).toBe(login?.timestamp)
    }
    // Known events carry no anonymous id.
    for (const e of events) {
      if (e.anonymous_id === "") expect(e.distinct_id).toMatch(/^u\d+$/)
    }
  })

  it("covers skewed projects, 2 to 3 environments, about 50 names and funnels", () => {
    const { events } = all({ ...small, rows: 20000, users: 2000 })
    const perProject = new Map<string, number>()
    for (const e of events) {
      perProject.set(e.project_id, (perProject.get(e.project_id) ?? 0) + 1)
    }
    const sizes = [...perProject.values()].sort((a, b) => b - a)
    expect(sizes[0]).toBeGreaterThan((sizes[sizes.length - 1] ?? 0) * 1.5)
    const envs = new Set(events.map((e) => e.environment))
    expect(envs.size).toBeGreaterThanOrEqual(2)
    expect(envs.size).toBeLessThanOrEqual(3)
    expect(new Set(events.map((e) => e.event_name)).size).toBeGreaterThan(15)
    const step1 = events.filter((e) => e.event_name === FUNNEL_3[0]).length
    const step3 = events.filter((e) => e.event_name === FUNNEL_3[2]).length
    expect(step1).toBeGreaterThan(step3)
    expect(step3).toBeGreaterThan(0)
  })

  it("targets the largest project and has data for it", () => {
    const targets = benchTargets(small)
    const data = collectOracleData(small)
    expect(
      data.events.some(
        (e) =>
          e.project_id === targets.project &&
          e.environment === targets.environment,
      ),
    ).toBe(true)
  })

  it("validates parameters", () => {
    expect(() => resolveParams({ environments: 5 })).toThrow()
    expect(() => resolveParams({ eventNames: 3 })).toThrow()
    expect(() => resolveParams({ startDate: "tomorrow" })).toThrow()
  })

  it("chooses the batch size from the scale and honours an explicit one", () => {
    expect(resolveParams({ rows: 1_000_000 }).batchSize).toBe(100_000)
    expect(resolveParams({ rows: 10_000_000 }).batchSize).toBe(1_000_000)
    expect(resolveParams({ rows: 100_000_000 }).batchSize).toBe(1_000_000)
    expect(resolveParams({ rows: 10_000_000, batchSize: 5 }).batchSize).toBe(5)
  })

  it("counts the distinct users it generated", () => {
    const stats = { distinctUsers: 0 }
    for (const b of generateBatches(small, stats)) void b
    expect(stats.distinctUsers).toBeGreaterThan(0)
    expect(stats.distinctUsers).toBeLessThanOrEqual(small.users)
  })

  it("rejects parameters that would need a second pass over the users", () => {
    const tooFew = resolveParams({ ...small, rows: 4000, users: 2 })
    expect(() => [...generateBatches(tooFew)]).toThrow(/increase --users/)
  })
})
