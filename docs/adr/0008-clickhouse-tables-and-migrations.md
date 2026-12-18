# 0008. ClickHouse tables, identity view and migrations

Status: accepted · Date: 2026-12-17

## Context

ADR-0001 fixes the event envelope: a client-generated `event_id` for idempotent retries, a client `timestamp` that is never clamped, and a server `received_at`. ADR-0003 adds `environment` (from the API key) and resolves identity at query time through a materialised view (first link wins by timestamp) with an unmerge override table. It left two questions to an event-table benchmark: the cost of joining through the identity mapping, and whether `environment` belongs in the events sort key. ADR-0006 keeps event storage keyed by `project_id`, with no organization id on events.

This ADR records the ClickHouse tables, the dedupe contract, the identity objects, the migration tooling and the benchmark that chose the sort key. The tables live in `packages/clickhouse/sql/`, the runner in `packages/clickhouse/src/`, and the benchmark in `packages/clickhouse/bench/`.

## Decision

### Events table

One deduplicated table, `events` (`sql/0001_events.sql`):

```sql
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(timestamp)
ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)
```

- **Sort key.** `event_name` comes before the date. This is the key called K3 in the benchmark below. Funnel queries filter on a few event names, and with this key they read about 6 MB at 10M rows against about 51 MB with the date-first key (K1). Retention reads the same with both keys. `environment` stays in the key so that the per-environment filter of ADR-0003 is index-assisted; without it (K2) a per-environment retention query read 130.3 MB instead of 104.5 MB. The price is size: settled, K3 stores 539.6 MB compressed against 482.8 MB for K1 (12% more).
- **No separate `PRIMARY KEY`.** The primary index is the whole sort key, including the `event_id` UUID at the end.
- **Monthly partitions** stay, for retention by dropping whole partitions, not for speed. The benchmark found no partition cost for queries that read without a dedupe mode. Queries with `FINAL` did cost more on the partitioned table (see the results). ClickHouse rejects a whole insert block whose rows fall into more than 100 partitions (`max_partitions_per_insert_block`, default 100, which throws by default). Client timestamps are never clamped (ADR-0001), so one batch with timestamps spread over more than 100 months is rejected whole, and skewed client clocks scatter small parts into old partitions. Ingest must handle both: split or reject such batches before insert, and not let one bad timestamp fail a whole batch.

### Column types

- `environment` and `event_name` are `LowCardinality(String)`.
- No `Nullable` column. An empty string means absent for `anonymous_id` and `session_id` (both `DEFAULT ''`). `plan_version` is `UInt32 DEFAULT 0`, and 0 means unplanned (plan versions are positive). The optional JSON and Map columns use their implicit empty value.
- `timestamp` and `received_at` are `DateTime64(3, 'UTC')`.
- `properties`, `user_properties` and `context` are `JSON`; `groups` is `Map(String, String)`.
- The benchmark does not decide JSON versus a map versus extracted hot columns for `properties`, because its funnel, retention and trend queries never read properties. That stays open for the first report that filters on properties.

### Dedupe contract

- Duplicates collapse only at merge time, and only rows with an identical full sort key collapse. The row with the highest `received_at` is kept.
- **Retry invariant.** A retry must resend an identical `event_id`, `event_name` and `distinct_id` and a `timestamp` on the same UTC date. `project_id` and `environment` come from the API key. A resend that differs in any key field is a distinct row. A resend that differs only in the time of day on the same date does dedupe; the later `received_at` wins, so that resend's timestamp is kept.
- There is no insert-level dedupe: no `insert_deduplication_token` and no `non_replicated_deduplication_window` (left at its default of 0).
- Until parts merge, readers choose one of three read modes: none, `FINAL`, or `LIMIT 1 BY` on the sort key ordered by `received_at` descending. All three were measured (results below). Distinct-user counts (funnels, retention) are not affected by duplicates. Event counts (trends) over-count on unmerged data without a dedupe mode. The report-spec layer chooses the mode per report.

### Identity

This extends ADR-0003.

- `identity_links_mv` (`sql/0003`) feeds `identity_links` (`sql/0002`), an `AggregatingMergeTree` keyed by `(project_id, anonymous_id, distinct_id)` that keeps `min` of the first link timestamp (`first_linked_at`) and the `sum` of link events.
- `identity_mapping` (`sql/0005`) is a view. It resolves first link wins with `argMin` on `first_linked_at` per `(project_id, anonymous_id)` and reports `conflicting_ids` and `conflicting_events`. It leaves out links listed in `identity_overrides` (`sql/0004`). Suppressing the winning link promotes the next link; nothing is deleted.
- **Self-links create no link.** A link requires `anonymous_id` and `distinct_id` both non-empty and different. SDKs send `distinct_id = anonymous_id` for anonymous events. Without this rule that self-link would be the earliest link, would win, and the later login link would never resolve the pre-login events.
- **Resolution needs `join_use_nulls = 1`.** Resolution queries must set `join_use_nulls = 1`, or test for the empty string explicitly. With the default `join_use_nulls = 0`, `LEFT JOIN` and `ANY LEFT JOIN` return an empty string for unmatched rows, so `coalesce(m.distinct_id, e.distinct_id)` silently resolves every unlinked user to the empty string.
- **Join form.** At 10M rows, a plain `LEFT JOIN`, an `ANY LEFT JOIN` and a `complex_key_hashed` dictionary lookup gave the same answers as the reference. Plain and `ANY` joins were indistinguishable in time. The dictionary was faster by 14 to 25 ms and used less memory (results below). At this scale every form costs tens of milliseconds. No form is fixed yet; a dictionary needs a refresh policy, because the mapping changes with every new link.
- **Known gaps.** These are tested and recorded, not fixed:
  - Duplicate retries of a link event that is not the winner inflate `conflicting_events`. The view counts every insert, even after the events table has deduplicated.
  - A late event with an earlier timestamp can flip the winner.
  - Equal `first_linked_at` values have no tie-breaker.
  - For the same reason as the first gap, a backfill or repartition that re-inserts events double counts link events.

  These gaps are to be fixed by an amendment of ADR-0003.

### Migrations

- **Runner.** A small TypeScript runner in the repository (`src/migrate.ts`, CLI `src/cli.ts` with `up`, `status` and `reset`), not an external tool.
- **Forward-only.** There are no down migrations; a rollback is a new migration.
- **Files.** Each `.sql` file holds one statement and is named `NNNN_name.sql` (enforced by `src/sql-files.ts`: four digits, lower-case snake case, unique number).
- **Idempotent DDL.** A lint test (`src/migration-lint.test.ts`) allows only guarded forms: `CREATE ... IF NOT EXISTS`, `DROP ... IF EXISTS`, and `ALTER TABLE` sub-commands with `IF [NOT] EXISTS`. Anything else fails, as does more than one statement in a file.
- **Checksums.** The sha256 checksum of each file is recorded in `schema_migrations`. A changed applied file fails the run before anything is applied, and so does an applied file that has gone missing.
- **Lock.** An expiring lock row in `schema_migrations_lock`. The TTL is 10 minutes (`DEFAULT_LOCK_TTL_MS`, overridable through the `lockTtlMs` option) and the lock is never renewed. ClickHouse has no transactions or advisory locks, so the lock is a best-effort mutual exclusion built on insert-then-read: a runner inserts its row, and holds the lock if its row is the earliest live one. A narrow race remains, because two inserts can commit in a different order than their timestamps. Re-checking ownership before each statement and again before recording it narrows the race. The worst case is one idempotent statement running twice and, rarely, a duplicate bookkeeping row, which the runner and `status` tolerate because they treat applied names as a set. A statement that runs longer than the TTL still succeeds but is not recorded; running `up` again records it.
- **Reset.** `reset` drops and recreates the database, then applies every migration. It is always refused when `NODE_ENV=production`. Otherwise the database name must be `baliset` or `baliset_test_` followed by letters, digits and underscores, and the host must be `localhost`, `127.0.0.1` or `::1`. `--allow-non-local` overrides only the name and host checks, never the production check.
- **Mise tasks.**
  - `db:migrate:clickhouse` and `db:migrate:clickhouse:status` run `up` and `status` against the local database.
  - `db:clickhouse:check` applies the migrations twice and prints the status; CI runs it against an empty database.
  - `test:clickhouse` runs the package tests against the local database.
  - `bench:clickhouse` runs the benchmark, and `bench:clickhouse:smoke` runs it on 50,000 rows in a temporary database.

### Single node, no cluster

The SQL uses no `ON CLUSTER` and no `Replicated*` engines; the default deployment is a single node. Converting to a cluster has not been tried. It would take these steps:

1. Change the engines to `ReplicatedReplacingMergeTree`, `ReplicatedAggregatingMergeTree` and `ReplicatedMergeTree`.
2. Make the runner's `schema_migrations` and `schema_migrations_lock` replicated, or keep them on one designated node. The lock's correctness depends on every runner reading the same table.
3. Add `ON CLUSTER` to every DDL statement, through a new migration or runner templating.
4. Add a `Distributed` table over `events` for inserts and reads; the materialised view must then sit on the local tables.
5. Keep the idempotence lint: every statement stays guarded.

### Drift test

`src/drift.test.ts` compares the columns of `events` (from `system.columns` after migrating a temporary database) with the fields of `StoredEvent` from `@baliset/schema`. CI fails on any of these:

- a field without a column, or a column without a field;
- a type that differs from the expected mapping;
- a `Nullable` column;
- an optional field whose column has no default (JSON and Map columns are exempt);
- a required field whose column has a default.

To support this, `StoredEvent` gained `environment`, as ADR-0003 required; ADR-0001 is amended accordingly.

### Benchmark results (10M rows)

Only the 10M run is recorded here. The 100M run had not finished when this ADR was written; it remains a follow-up (see Consequences). All MB figures are 10^6 bytes, read from `system.query_log` (first warm run). Times are the warm median in milliseconds.

**Candidates.** All candidates use `ReplacingMergeTree(received_at)` and identical columns:

- K1 `(project_id, environment, toDate(timestamp), event_name, distinct_id, event_id)`, monthly partitions. This was the earlier hypothesis.
- K2 `(project_id, event_name, toDate(timestamp), distinct_id, event_id)`, monthly partitions.
- K3 `(project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)`, monthly partitions. This is the chosen key.
- K1 without partitions.

The reference table is a plain `MergeTree` with `ORDER BY tuple()` that holds every unique event exactly once.

Stored size of the settled tables (10,000,000 rows, compressed):

| table                 | compressed MB | uncompressed MB |
| --------------------- | ------------: | --------------: |
| K1                    |         482.8 |          1523.3 |
| K1 without partitions |         482.6 |          1523.3 |
| K2                    |         547.3 |          1502.0 |
| K3                    |         539.6 |          1504.8 |
| reference             |         382.0 |          1525.7 |

The reference holds no duplicates and has no sort key, so it is not a like-for-like size comparison.

Settled tables, no dedupe mode, MB read / warm median ms. The `_env` queries filter one environment; `_allenv` queries filter none.

| query                        | K1         | K1 without partitions | K2         | K3         |
| ---------------------------- | ---------- | --------------------- | ---------- | ---------- |
| funnel, 3 steps, `_env`      | 50.8 / 30  | 50.8 / 30             | 6.2 / 12   | 5.6 / 11   |
| funnel, 5 steps, `_env`      | 58.3 / 27  | 62.8 / 30             | 6.8 / 13   | 5.8 / 19   |
| funnel, 3 steps, `_allenv`   | 76.1 / 42  | 77.0 / 33             | 6.1 / 14   | 11.1 / 17  |
| retention, 7 days, `_env`    | 104.5 / 73 | 103.8 / 62            | 130.3 / 93 | 104.5 / 82 |
| retention, 7 days, `_allenv` | 127.1 / 82 | 126.7 / 75            | 127.1 / 98 | 127.1 / 85 |
| trend, `_env`                | 45.4 / 16  | 45.1 / 16             | 56.8 / 28  | 45.4 / 17  |
| trend, `_allenv`             | 53.6 / 14  | 53.3 / 12             | 53.6 / 14  | 53.6 / 13  |

At 10M rows the time differences are tens of milliseconds on a shared 2-core host (every query in this table finishes in under 100 ms), too small to rank the keys by time. The measured gain of K3 is read volume (about 7 to 10 times less for funnels). It should turn into time at larger scale, but no run has confirmed that yet.

**Partitioning.** On settled data without a dedupe mode, K1 and K1 without partitions read the same and ran within noise (tables above). With `FINAL`, the partitioned table cost more. On settled data the unpartitioned table holds a single part, and `FINAL` on it read the same as no mode for retention and trend (75.0 against 50.8 MB for the 3-step funnel). The partitioned table holds one part per month, and `FINAL` read more:

- funnel, 3 steps, `_env`: 121.1 MB / 63 ms partitioned against 75.0 MB / 44 ms unpartitioned;
- retention, 7 days, `_env`: 169.2 MB / 136 ms against 103.8 MB / 65 ms;
- trend, `_allenv`: 211.0 MB / 169 ms against 53.3 MB / 20 ms.

On unmerged data `FINAL` on K1 was 1.4 to 1.5 times slower than on K1 without partitions (361 against 236 ms, 367 against 257 ms, and 421 against 303 ms for the same three queries). The setting `do_not_merge_across_partitions_select_final` may remove this cost but was not measured. Monthly partitions stay for retention, and this cost is to be rechecked at 100M.

**Read modes on K3**, warm median ms for none / `FINAL` / `LIMIT 1 BY`:

| query                        | settled         | unmerged         |
| ---------------------------- | --------------- | ---------------- |
| funnel, 3 steps, `_env`      | 11 / 20 / 37    | 30 / 117 / 74    |
| funnel, 5 steps, `_env`      | 19 / 25 / 34    | 35 / 174 / 76    |
| retention, 7 days, `_env`    | 82 / 472 / 1100 | 93 / 396 / 1310  |
| retention, 7 days, `_allenv` | 85 / 177 / 1385 | 100 / 426 / 1550 |
| trend, `_env`                | 17 / 104 / 961  | 28 / 358 / 1107  |
| trend, `_allenv`             | 13 / 126 / 1287 | 27 / 380 / 1346  |

- **`FINAL`.** `FINAL` was 1.3 to 9.7 times slower than no mode on settled data and 3.9 to 14.1 times slower on unmerged data. On unmerged data it peaked at about 400 MB of memory for retention and trend queries, against at most 36 MB without a mode. The settled retention `_env` figure is noisy: its warm runs took 472, 1,827 and 226 ms.
- **`LIMIT 1 BY`.** On retention and trend queries `LIMIT 1 BY` was an order of magnitude slower than no mode (13 to 99 times) and 2.3 to 10.2 times slower than `FINAL`, with 621 to 683 MB of peak memory. On funnels it filters before deduplicating, so it was cheaper than `FINAL` on unmerged data.
- **Over-counting.** Without a dedupe mode on unmerged data, the trend queries over-counted on all four candidates; these are the 8 results labelled overcount. The all-environment trend counted 62,606 extra events and the single-environment trend 50,051. All other results equalled the reference.

**Identity join forms on K3**, no dedupe mode, warm median ms for: no identity / `LEFT JOIN` / `ANY LEFT JOIN` / dictionary:

| query                   | settled           | unmerged          |
| ----------------------- | ----------------- | ----------------- |
| funnel, 3 steps, `_env` | 11 / 40 / 37 / 15 | 30 / 60 / 55 / 37 |
| funnel, 5 steps, `_env` | 19 / 41 / 40 / 23 | 35 / 63 / 57 / 43 |

Peak memory for the identity queries was about 23 to 24 MB with either join and 4.7 to 8.7 MB with the dictionary. The dictionary held 115,857 keys in 18,870,504 bytes.

### Benchmark method and caveats

- **Generator.** The generator (`bench/generator.ts`) is seeded. The 10M run used seed 42 with these parameters:
  - 20 projects with zipf-skewed sizes, 2 or 3 environments each, and 50 event names with skewed frequencies;
  - 500,000 requested users, 90 days from 2026-09-01, so three monthly partitions;
  - link density 0.4, retry share 0.02, funnel share 0.15, returning share 0.4.

  It produced 10,000,000 unique events plus 200,374 retry rows (about 2%), 115,857 identity links and 289,813 distinct users.

- **Tables and states.** Five tables: K1, K2, K3, K1 without partitions, and the reference. Each candidate was measured in two merge states:
  - "Settled": `OPTIMIZE FINAL`, then waiting until no merges ran.
  - "Unmerged": never merged, with every 500,000-row insert batch spanning all partitions, which gave 21 parts per partition. This is a worst case for duplicates and part counts, not a model of real ingest.
- **Queries.** Three read modes, and three identity forms on the identity funnels.
- **Reference answers.** They are computed on the reference table, and the three identity forms had to agree there before any timing ran. Every measured result was compared with them; a mismatch fails the run, except over-counts on unmerged data without a dedupe mode, which are recorded. All 312 measurements passed: 304 equalled the reference and 8 were labelled overcounts.
- **Timing.** Each query had one cold run, after dropping the mark, uncompressed and query condition caches, then 3 warm runs; the median of the warm runs is reported. Bytes read and memory come from the query log. The execution order is a seeded random shuffle.
- **Hardware.** ClickHouse 25.8.33.6 in Docker on a laptop host, with 2 logical cores and 7.8 GiB of memory visible to the server, sharing the host with other containers. The OS page cache is not dropped on cold runs.
- **Counters.** `read_rows` is not comparable across read modes: `FINAL` can report more rows than the table holds.
- **Batch size.** A first 100M load attempt with 1,000,000-row insert batches exhausted the server's memory, so the default batch is 500,000 rows from 10M rows up.
- **Scope.** The results show relative cost, not production sizing.
- **Reproduce** with `mise run bench:clickhouse -- all --rows 10000000 --seed 42 --database baliset_bench_10m --query-timeout 600 --warm-runs 3`. The JSON and markdown results go to `packages/clickhouse/bench/out/`, which is git-ignored.

### ClickHouse agent skill rules

These rules come from the `clickhouse-best-practices` skill (ADR-0007).

**Rules that changed the design:**

- `schema-pk-prioritize-filters` and `schema-pk-filter-on-orderby`: the key leads with the columns every report filters on. After measurement the key moved from date-first to `event_name`-first.
- `schema-types-avoid-nullable`: no `Nullable` columns; defaults mean absent, and the drift test enforces it.
- `schema-partition-lifecycle`, `schema-partition-query-tradeoffs` and `schema-partition-start-without`: partitioning is for lifecycle, so the benchmark compared K1 with and without monthly partitions instead of assuming either.
- `query-join-use-any` and `query-join-consider-alternatives`: `ANY LEFT JOIN` and a dictionary were measured beside the plain join for identity resolution. The dictionary caveat applies: keys must be unique, and the mapping view returns one row per `(project_id, anonymous_id)`.

**Rules that only confirmed it:**

- `schema-pk-cardinality-order`: the low-cardinality columns lead and `event_id` is last.
- `schema-types-lowcardinality`: `LowCardinality` for `environment` and `event_name`.
- `schema-json-when-to-use`: `JSON` only for open-ended properties and context.
- `insert-optimize-avoid-final`: `FINAL` in `SELECT` is acceptable, but it was measured beside `LIMIT 1 BY` and no mode. `OPTIMIZE FINAL` appears only in the benchmark's settle step, never in the product.

**Rule deliberately not followed:**

- `query-join-null-handling` recommends `join_use_nulls = 0`. Identity resolution needs `join_use_nulls = 1`, because the empty string is ambiguous there (see Identity).

## Alternatives

- **K1, date before `event_name`** (the earlier hypothesis). Rejected: it is 12% smaller, but funnels read about 7 to 10 times more data.
- **K2, no `environment` in the key.** Rejected: it gives the same funnel gain, but per-environment queries scan more (retention `_env` 130.3 MB against 104.5 MB), and the environment filter of ADR-0003 is no longer index-assisted.
- **No partitioning.** Rejected for now: queries without a dedupe mode showed no cost from partitions, but retention would need row deletes or a table rebuild. The `FINAL` cost above keeps this open for the 100M run.
- **Insert-level dedupe** (`insert_deduplication_token` or `non_replicated_deduplication_window`). Rejected: retries from offline queues arrive in different batches, possibly much later, so a bounded insert window does not cover them, and merge-time dedupe on the sort key is needed anyway.
- **`clickhouse-migrations` (npm, MIT, TypeScript).** Rejected: a small project, and the guarantees needed here (checksum drift, an expiring lock, the reset guard, the idempotence lint) would still need code around it. The in-repository runner is a few hundred lines with no new dependency.
- **Goose or golang-migrate.** Rejected: both are Go binaries, a second toolchain beside pnpm and mise, and neither provides the reset guard or the idempotence lint.
- **Down migrations.** Rejected: most ClickHouse DDL cannot be reversed without losing data, so a rollback is a new forward migration.
- **`Replicated*` engines and `ON CLUSTER` from the start.** Rejected: the default deployment is a single node, and the conversion steps above are documented instead.

## Consequences

- Ingest must keep the retry invariant (identical `event_id`, `event_name`, `distinct_id` and timestamp date), and must handle batches that span more than 100 months or carry skewed timestamps.
- The report-spec layer picks a read mode per report. Distinct-user reports can read without a dedupe mode; event counts need `FINAL` or `LIMIT 1 BY` until parts merge.
- Resolution queries must set `join_use_nulls = 1` or test for the empty string.
- A local database migrated before the sort-key change must be reset once (`reset`): `0001_events.sql` changed before release, so its recorded checksum no longer matches.
- Open follow-ups:
  - Run the benchmark at 100M rows. The 1B run is optional.
  - Amend ADR-0003 for the identity gaps above.
  - Benchmark a `PRIMARY KEY` that is a prefix of the sort key. The primary index now holds the whole key, including a UUID.
  - Measure `do_not_merge_across_partitions_select_final` against the `FINAL` partition cost.
  - Decide JSON, a map or hot columns for `properties`.
  - Retention defaults and erasure latency remain open, as in ADR-0003.
