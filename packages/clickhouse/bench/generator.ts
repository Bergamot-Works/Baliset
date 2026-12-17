import type { EventRow } from "../src/test-utils"

// Seeded synthetic workload. Everything is a pure function of the parameters:
// user attributes come from stateless hashes, event content from a per-user
// PRNG, so nothing but small buffers is held in memory at any scale.

export interface GeneratorParams {
  /** Unique events to generate (retries are extra rows on top of this). */
  rows: number
  seed: number
  /** Number of projects; sizes follow a zipf skew (a few large, long tail). */
  projects: number
  /** Maximum environments per project (2 or 3); each project has 2 or 3. */
  environments: number
  /** Total distinct event names, about 50. */
  eventNames: number
  /** Distinct users (known ids); 0 means derive from rows. */
  users: number
  days: number
  /** First day of history, YYYY-MM-DD (UTC). */
  startDate: string
  /** Share of users with an anonymous phase followed by a login link. */
  linkDensity: number
  /** Share of unique events that are resent as a duplicate retry. */
  retryShare: number
  /** Share of visits that walk a 3-step or 5-step funnel. */
  funnelShare: number
  /** Share of users who come back on later days (retention behaviour). */
  returningShare: number
  /** Rows per insert batch; 0 means automatic (1,000,000 from 10M rows). */
  batchSize: number
}

export const DEFAULT_PARAMS: GeneratorParams = {
  rows: 1_000_000,
  seed: 42,
  projects: 20,
  environments: 3,
  eventNames: 50,
  users: 0,
  days: 90,
  startDate: "2026-09-01",
  linkDensity: 0.4,
  retryShare: 0.02,
  funnelShare: 0.15,
  returningShare: 0.4,
  batchSize: 0,
}

export function resolveParams(
  overrides: Partial<GeneratorParams> = {},
): GeneratorParams {
  const merged = { ...DEFAULT_PARAMS, ...overrides }
  if (merged.users <= 0) {
    merged.users = Math.max(20, Math.round(merged.rows / 20))
  }
  if (!(merged.environments === 2 || merged.environments === 3)) {
    throw new Error("environments must be 2 or 3")
  }
  if (merged.eventNames < 12) throw new Error("eventNames must be at least 12")
  if (!/^\d{4}-\d{2}-\d{2}$/.test(merged.startDate)) {
    throw new Error("startDate must be YYYY-MM-DD")
  }
  if (merged.batchSize <= 0) {
    merged.batchSize = merged.rows >= 10_000_000 ? 1_000_000 : 100_000
  }
  return merged
}

export interface LinkRow {
  project_id: string
  anonymous_id: string
  distinct_id: string
  first_linked_at: string
  link_events: number
}

export type Batch =
  | { kind: "events"; rows: EventRow[] }
  | { kind: "retries"; rows: EventRow[] }
  | { kind: "links"; rows: LinkRow[] }

export const FUNNEL_3 = ["landing_view", "signup_start", "signup_complete"]
export const FUNNEL_5 = [
  "product_view",
  "add_to_cart",
  "checkout_start",
  "payment_submit",
  "purchase_complete",
]
export const LOGIN_EVENT = "user_login"
const ENVIRONMENTS = ["production", "staging", "development"]
const ENV_WEIGHTS = [0.8, 0.15, 0.05]
const BASE_NAMES = [
  "page_view",
  "button_click",
  "scroll_depth",
  "search",
  "form_view",
  "video_play",
  "file_download",
  "settings_open",
  "notification_view",
  "share_click",
  "menu_open",
  "tab_switch",
  "filter_apply",
  "export_click",
  "help_open",
]
const PATHS = ["/", "/pricing", "/docs", "/blog", "/app", "/settings", "/team"]
const BROWSERS = ["chrome", "firefox", "safari", "edge"]
const OSES = ["macos", "windows", "linux", "ios", "android"]
const COUNTRIES = ["DE", "US", "GB", "FR", "NL", "IN", "BR"]
const RETURN_OFFSETS = [1, 2, 3, 7, 14, 30]
const RETURN_CDF = [0.3, 0.45, 0.57, 0.77, 0.9, 1]
const DAY_MS = 86_400_000

// ---- hashing and PRNG -----------------------------------------------------

export function hash32(...parts: (number | string)[]): number {
  const text = parts.join("|")
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

export function hashUnit(...parts: (number | string)[]): number {
  return hash32(...parts) / 4294967296
}

// mulberry32
export class Rng {
  private state: number
  constructor(seed: number) {
    this.state = seed >>> 0
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive)
  }
  hex(length: number): string {
    let out = ""
    while (out.length < length) {
      out += this.int(65536).toString(16).padStart(4, "0")
    }
    return out.slice(0, length)
  }
}

function cdfIndex(cdf: number[], u: number): number {
  let lo = 0
  let hi = cdf.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (u <= (cdf[mid] ?? 1)) hi = mid
    else lo = mid + 1
  }
  return lo
}

function zipfCdf(n: number, s: number): number[] {
  const weights = Array.from({ length: n }, (_, i) => 1 / (i + 1) ** s)
  const total = weights.reduce((a, b) => a + b, 0)
  let acc = 0
  return weights.map((w) => (acc += w / total))
}

function weightedCdf(weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0)
  let acc = 0
  return weights.map((w) => (acc += w / total))
}

const ENV_CDFS = [2, 3].map((n) => weightedCdf(ENV_WEIGHTS.slice(0, n)))
function envCdf(count: number): number[] {
  return ENV_CDFS[count - 2] ?? []
}

function uuidFromHash(...parts: (number | string)[]): string {
  const hex = [0, 1, 2, 3]
    .map((i) =>
      hash32(...parts, i)
        .toString(16)
        .padStart(8, "0"),
    )
    .join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// UUIDv7-like: 48-bit millisecond timestamp, version 7, variant 10, random tail.
function uuidV7(ms: number, rng: Rng): string {
  const ts = ms.toString(16).padStart(12, "0").slice(-12)
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7${rng.hex(3)}-${(8 + rng.int(4)).toString(16)}${rng.hex(3)}-${rng.hex(12)}`
}

// UTC text form used by the events table.
export function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "")
}

// ---- model ----------------------------------------------------------------

export interface Model {
  params: GeneratorParams
  projectIds: string[]
  projectCdf: number[]
  environmentCounts: number[]
  genericNames: string[]
  genericCdf: number[]
  startMs: number
}

export function buildModel(params: GeneratorParams): Model {
  const { seed, projects } = params
  const genericCount = Math.max(1, params.eventNames - 9)
  const genericNames = Array.from({ length: genericCount }, (_, i) =>
    i < BASE_NAMES.length ? (BASE_NAMES[i] ?? "") : `feature_${i + 1}`,
  )
  return {
    params,
    projectIds: Array.from({ length: projects }, (_, i) =>
      uuidFromHash(seed, "project", i),
    ),
    projectCdf: zipfCdf(projects, 1.1),
    environmentCounts: Array.from({ length: projects }, (_, i) =>
      i === 0 || params.environments === 2
        ? params.environments
        : hashUnit(seed, "envs", i) < 0.5
          ? 3
          : 2,
    ),
    genericNames,
    genericCdf: zipfCdf(genericCount, 1.2),
    startMs: Date.parse(`${params.startDate}T00:00:00.000Z`),
  }
}

export interface BenchTargets {
  project: string
  environment: string
  funnel3: string[]
  funnel5: string[]
}

// The largest project and its main environment: the queries run against these.
export function benchTargets(params: GeneratorParams): BenchTargets {
  return {
    project: buildModel(params).projectIds[0] ?? "",
    environment: "production",
    funnel3: FUNNEL_3,
    funnel5: FUNNEL_5,
  }
}

// ---- per-user generation --------------------------------------------------

interface Draft {
  ts: number
  name: string
  props: Record<string, unknown>
  session: string
}

const FUNNEL_CONTINUE: Record<number, number[]> = {
  3: [0.55, 0.6],
  5: [0.7, 0.55, 0.6, 0.5],
}

function visitDrafts(
  model: Model,
  rng: Rng,
  startTs: number,
  session: string,
): Draft[] {
  const { params } = model
  const drafts: Draft[] = []
  let ts = startTs
  const gap = () =>
    1000 + Math.min(600_000, Math.floor(-Math.log(1 - rng.next()) * 20_000))
  const generic = (): Draft => {
    const name =
      model.genericNames[cdfIndex(model.genericCdf, rng.next())] ?? "page_view"
    return {
      ts,
      name,
      props: { path: PATHS[rng.int(PATHS.length)], value: rng.int(100) },
      session,
    }
  }
  if (rng.next() < params.funnelShare) {
    const five = rng.next() < 0.4
    const steps = five ? FUNNEL_5 : FUNNEL_3
    const cont = FUNNEL_CONTINUE[steps.length] ?? []
    for (let i = 0; i < steps.length; i++) {
      drafts.push({
        ts,
        name: steps[i] ?? "",
        props: { step: i + 1, path: PATHS[rng.int(PATHS.length)] },
        session,
      })
      ts += gap()
      if (i < steps.length - 1 && rng.next() >= (cont[i] ?? 0)) break
      for (let n = rng.int(3); n > 0; n--) {
        drafts.push(generic())
        ts += gap()
      }
    }
    return drafts
  }
  let count = 1
  while (rng.next() < 0.8 && count < 40) count++
  for (let i = 0; i < count; i++) {
    drafts.push(generic())
    ts += gap()
  }
  return drafts
}

export interface UserOutput {
  events: EventRow[]
  link: LinkRow | null
}

export function generateUser(model: Model, userIndex: number): UserOutput {
  const { params } = model
  const { seed, days } = params
  const u = (salt: string) => hashUnit(seed, "user", userIndex, salt)
  const projectIdx = cdfIndex(model.projectCdf, u("project"))
  const projectId = model.projectIds[projectIdx] ?? ""
  const envCount = model.environmentCounts[projectIdx] ?? 2
  const environment =
    ENVIRONMENTS[cdfIndex(envCdf(envCount), u("env"))] ?? "production"
  const linked = u("link") < params.linkDensity
  const returning = u("returning") < params.returningShare
  const firstDay = Math.floor(u("first") * days)
  const distinctId = `u${userIndex}`
  const anonymousId = `a${userIndex}-${hash32(seed, "anon", userIndex).toString(16)}`
  // 1.5x head room: generation is a single pass over the users and the last
  // users are cut off at `rows`, so the budgets must sum to more than `rows`.
  const mean = Math.max(1, (params.rows / params.users) * 1.5)
  const budget = Math.min(
    Math.ceil(mean * 100),
    Math.floor(0.6 * mean * (1 - u("activity")) ** (-1 / 2.5)) + 1,
  )

  const rng = new Rng(hash32(seed, "events", userIndex))
  const drafts: Draft[] = []
  for (let visit = 0; visit < 200 && drafts.length < budget; visit++) {
    let offset = 0
    if (visit > 0 && returning) {
      offset = RETURN_OFFSETS[cdfIndex(RETURN_CDF, rng.next())] ?? 1
    }
    const day = firstDay + offset
    if (day >= days) continue
    const start = model.startMs + day * DAY_MS + rng.int(20 * 3_600_000)
    drafts.push(...visitDrafts(model, rng, start, `s${rng.hex(10)}`))
  }
  // Strictly increasing timestamps, at least a second apart, so funnel order
  // never depends on a tie.
  drafts.sort((a, b) => a.ts - b.ts)
  for (let i = 1; i < drafts.length; i++) {
    const prev = drafts[i - 1]
    const cur = drafts[i]
    if (prev && cur && cur.ts - prev.ts < 1000) cur.ts = prev.ts + 1000
  }

  const userProperties = {
    country: COUNTRIES[hash32(seed, "country", userIndex) % COUNTRIES.length],
    plan: u("plan") < 0.2 ? "pro" : "free",
  }
  const groups: Record<string, string> =
    u("group") < 0.3
      ? { company: `c${hash32(seed, "company", userIndex) % 500}` }
      : {}
  const context = {
    browser: BROWSERS[hash32(seed, "browser", userIndex) % BROWSERS.length],
    os: OSES[hash32(seed, "os", userIndex) % OSES.length],
    locale: "en",
  }

  let loginAt = -1
  if (linked && drafts.length >= 2) loginAt = 1 + rng.int(drafts.length - 1)
  const events: EventRow[] = []
  let link: LinkRow | null = null
  drafts.forEach((d, i) => {
    const row = (
      ts: number,
      name: string,
      distinct: string,
      anonymous: string,
      props: Record<string, unknown>,
    ): EventRow => ({
      project_id: projectId,
      environment,
      event_id: uuidV7(ts, rng),
      event_name: name,
      timestamp: formatTimestamp(ts),
      received_at: formatTimestamp(ts + 50 + rng.int(2000)),
      distinct_id: distinct,
      anonymous_id: anonymous,
      session_id: d.session,
      properties: props,
      user_properties: userProperties,
      groups,
      context,
      plan_version: 0,
    })
    if (i === loginAt) {
      const ts = d.ts - 1
      events.push(row(ts, LOGIN_EVENT, distinctId, anonymousId, {}))
      link = {
        project_id: projectId,
        anonymous_id: anonymousId,
        distinct_id: distinctId,
        first_linked_at: formatTimestamp(ts),
        link_events: 1,
      }
    }
    const known = loginAt < 0 || i >= loginAt
    events.push(
      known
        ? row(d.ts, d.name, distinctId, "", d.props)
        : row(d.ts, d.name, anonymousId, anonymousId, d.props),
    )
  })
  return { events, link }
}

// ---- streaming ------------------------------------------------------------

export interface GeneratorStats {
  /** Users that produced at least one event. */
  distinctUsers: number
}

export function* generateBatches(
  params: GeneratorParams,
  stats: GeneratorStats = { distinctUsers: 0 },
): Generator<Batch> {
  const model = buildModel(params)
  const { rows, users, retryShare, seed, batchSize } = params
  let events: EventRow[] = []
  let retries: EventRow[] = []
  let links: LinkRow[] = []
  let emitted = 0

  // One pass over the users only: a second pass would reuse the same users
  // and overlap their timelines.
  for (let idx = 0; idx < users && emitted < rows; idx++) {
    const out = generateUser(model, idx)
    const kept = out.events.slice(0, rows - emitted)
    if (kept.length) stats.distinctUsers++
    emitted += kept.length
    events.push(...kept)
    const retryRng = new Rng(hash32(seed, "retry", idx))
    for (const e of kept) {
      if (retryRng.next() < retryShare) {
        const delay = 1000 + retryRng.int(300_000)
        retries.push({
          ...e,
          received_at: formatTimestamp(
            Date.parse(`${e.received_at.replace(" ", "T")}Z`) + delay,
          ),
        })
      }
    }
    if (out.link && kept.some((e) => e.event_name === LOGIN_EVENT)) {
      links.push(out.link)
    }
    if (events.length >= batchSize) {
      yield { kind: "events", rows: events }
      events = []
    }
    if (retries.length >= batchSize) {
      yield { kind: "retries", rows: retries }
      retries = []
    }
    if (links.length >= batchSize) {
      yield { kind: "links", rows: links }
      links = []
    }
  }
  if (emitted < rows) {
    throw new Error(
      `The parameters generate only ${emitted} of ${rows} events from ${users} users; increase --users or lower --rows (a second pass would overlap user timelines)`,
    )
  }
  if (events.length) yield { kind: "events", rows: events }
  if (retries.length) yield { kind: "retries", rows: retries }
  if (links.length) yield { kind: "links", rows: links }
}
