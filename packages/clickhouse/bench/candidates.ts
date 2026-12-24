// Candidate sort keys for the events table. Columns match sql/0001_events.sql
// (a test compares them), only the ORDER BY and PARTITION BY differ.

// Default candidates: built by the loader and measured by the runner unless
// --candidates names others.
export const CANDIDATE_NAMES = [
  "events_k1",
  "events_k2",
  "events_k3",
  "events_k1_nopart",
] as const
// Opt-in candidates: only built and measured when named in --candidates.
export const OPT_IN_CANDIDATE_NAMES = [
  "events_k3_nopart",
  "events_k3_pk",
] as const
export const ALL_CANDIDATE_NAMES = [
  ...CANDIDATE_NAMES,
  ...OPT_IN_CANDIDATE_NAMES,
] as const
export type CandidateName = (typeof ALL_CANDIDATE_NAMES)[number]

export const TRUTH_TABLE = "events_truth"

export interface Candidate {
  name: CandidateName
  label: string
  /** Sort key expressions; also the LIMIT 1 BY dedupe key. */
  orderBy: readonly string[]
  partitioned: boolean
  /** Explicit PRIMARY KEY (a prefix of orderBy); absent means the sort key. */
  primaryKey?: readonly string[]
}

const DEFAULT_CANDIDATES: readonly Candidate[] = [
  {
    name: "events_k1",
    label:
      "K1 (project, environment, date, event_name, distinct_id, event_id), monthly",
    orderBy: [
      "project_id",
      "environment",
      "toDate(timestamp)",
      "event_name",
      "distinct_id",
      "event_id",
    ],
    partitioned: true,
  },
  {
    name: "events_k2",
    label: "K2 (project, event_name, date, distinct_id, event_id), monthly",
    orderBy: [
      "project_id",
      "event_name",
      "toDate(timestamp)",
      "distinct_id",
      "event_id",
    ],
    partitioned: true,
  },
  {
    name: "events_k3",
    label:
      "K3 (project, environment, event_name, date, distinct_id, event_id), monthly",
    orderBy: [
      "project_id",
      "environment",
      "event_name",
      "toDate(timestamp)",
      "distinct_id",
      "event_id",
    ],
    partitioned: true,
  },
  {
    name: "events_k1_nopart",
    label: "K1 without partitioning",
    orderBy: [
      "project_id",
      "environment",
      "toDate(timestamp)",
      "event_name",
      "distinct_id",
      "event_id",
    ],
    partitioned: false,
  },
]

export const OPT_IN_CANDIDATES: readonly Candidate[] = [
  {
    name: "events_k3_nopart",
    label: "K3 without partitioning",
    orderBy: [
      "project_id",
      "environment",
      "event_name",
      "toDate(timestamp)",
      "distinct_id",
      "event_id",
    ],
    partitioned: false,
  },
  {
    name: "events_k3_pk",
    label: "K3 with PRIMARY KEY (project, environment, event_name, date)",
    orderBy: [
      "project_id",
      "environment",
      "event_name",
      "toDate(timestamp)",
      "distinct_id",
      "event_id",
    ],
    partitioned: true,
    primaryKey: [
      "project_id",
      "environment",
      "event_name",
      "toDate(timestamp)",
    ],
  },
]

/** The default candidates (the opt-in ones are in OPT_IN_CANDIDATES). */
export const CANDIDATES: readonly Candidate[] = DEFAULT_CANDIDATES
export const ALL_CANDIDATES: readonly Candidate[] = [
  ...DEFAULT_CANDIDATES,
  ...OPT_IN_CANDIDATES,
]

export function candidateByName(name: string): Candidate {
  const found = ALL_CANDIDATES.find((c) => c.name === name)
  if (!found) throw new Error(`Unknown candidate: ${name}`)
  return found
}

export const EVENT_COLUMNS = `project_id UUID,
    environment LowCardinality(String),
    event_id UUID,
    event_name LowCardinality(String),
    timestamp DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    distinct_id String,
    anonymous_id String DEFAULT '' COMMENT 'Empty string means absent (no Nullable).',
    session_id String DEFAULT '' COMMENT 'Empty string means absent (no Nullable).',
    properties JSON,
    user_properties JSON,
    groups Map(String, String),
    context JSON,
    plan_version UInt32 DEFAULT 0 COMMENT '0 means unplanned; plan versions are positive (no Nullable).'`

export function q(identifier: string): string {
  return `\`${identifier}\``
}

export function candidateDdl(database: string, candidate: Candidate): string {
  return `CREATE TABLE ${q(database)}.${q(candidate.name)}
(
    ${EVENT_COLUMNS}
)
ENGINE = ReplacingMergeTree(received_at)
${candidate.partitioned ? "PARTITION BY toYYYYMM(timestamp)\n" : ""}ORDER BY (${candidate.orderBy.join(", ")})${candidate.primaryKey ? `\nPRIMARY KEY (${candidate.primaryKey.join(", ")})` : ""}`
}

// Every unique event exactly once (no retries): the large-scale reference.
export function truthDdl(database: string): string {
  return `CREATE TABLE ${q(database)}.${q(TRUTH_TABLE)}
(
    ${EVENT_COLUMNS}
)
ENGINE = MergeTree
ORDER BY tuple()`
}

// Same text as sql/0002_identity_links.sql (the test in queries.test.ts
// compares them). The benchmark loads it directly from the generator's link
// data instead of through the materialised view.
export function identityLinksDdl(database: string): string {
  return `-- One row per (project, environment, anonymous_id, distinct_id) link with its
-- earliest event time. No event counter: resent events and re-inserted events only repeat a
-- min() that is already stored, so they cannot change anything.
CREATE TABLE ${q(database)}.identity_links_bench
(
    project_id UUID,
    environment LowCardinality(String),
    anonymous_id String,
    distinct_id String,
    first_linked_at SimpleAggregateFunction(min, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
ORDER BY (project_id, environment, anonymous_id, distinct_id)`
}

export function identityOverridesDdl(database: string): string {
  return `CREATE TABLE ${q(database)}.identity_overrides_bench
(
    project_id UUID,
    environment LowCardinality(String),
    anonymous_id String,
    distinct_id String,
    unmerged_at DateTime64(3, 'UTC') DEFAULT now64(3),
    actor String DEFAULT ''
)
ENGINE = MergeTree
ORDER BY (project_id, environment, anonymous_id, distinct_id)`
}

// Same text as sql/0005_identity_mapping_view.sql over the bench tables.
export function identityMappingViewDdl(database: string): string {
  const db = q(database)
  return `-- First link wins by event timestamp; equal timestamps go to the smaller
-- distinct_id. A late link with an earlier timestamp takes over, and the result
-- does not depend on insert order or merges. Overridden links are left out
-- first, so suppressing the winner promotes the next link. conflicting_ids is
-- the number of other distinct_ids linked to the same anonymous_id.
CREATE VIEW ${db}.identity_mapping_bench AS
SELECT
    project_id,
    environment,
    anonymous_id,
    winner AS distinct_id,
    ids - 1 AS conflicting_ids
FROM
(
    SELECT
        project_id,
        environment,
        anonymous_id,
        argMin(distinct_id, (first_linked_at, distinct_id)) AS winner,
        count() AS ids
    FROM
    (
        SELECT
            project_id,
            environment,
            anonymous_id,
            distinct_id,
            min(first_linked_at) AS first_linked_at
        FROM ${db}.identity_links_bench
        WHERE (project_id, environment, anonymous_id, distinct_id) NOT IN (
            SELECT project_id, environment, anonymous_id, distinct_id FROM ${db}.identity_overrides_bench
        )
        GROUP BY project_id, environment, anonymous_id, distinct_id
    )
    GROUP BY project_id, environment, anonymous_id
)`
}

// Dictionary layout: complex_key_hashed. The key is (project_id, environment,
// anonymous_id),
// a composite key, so the flat layout (UInt64 keys only) does not apply.
// The dictionary reads the mapping view from the same server through the
// native port, which needs the connecting user's name and password (the
// server masks the password in SHOW CREATE DICTIONARY).
export const DICTIONARY_LAYOUT = "complex_key_hashed"

export interface DictionaryCredentials {
  user: string
  password: string
}

function sqlString(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
}

export function identityDictionaryDdl(
  database: string,
  credentials?: DictionaryCredentials,
): string {
  const db = q(database)
  const auth = credentials
    ? ` USER ${sqlString(credentials.user)} PASSWORD ${sqlString(credentials.password)}`
    : ""
  return `CREATE DICTIONARY ${db}.identity_dict
(
    project_id UUID,
    environment String,
    anonymous_id String,
    distinct_id String
)
PRIMARY KEY project_id, environment, anonymous_id
SOURCE(CLICKHOUSE(QUERY ${sqlString(`SELECT project_id, environment, anonymous_id, distinct_id FROM ${db}.identity_mapping_bench`)}${auth}))
LIFETIME(0)
LAYOUT(COMPLEX_KEY_HASHED())`
}

export function metaDdl(database: string): string {
  return `CREATE TABLE ${q(database)}.bench_meta
(
    key String,
    value String
)
ENGINE = MergeTree
ORDER BY key`
}
