# 0008. ClickHouse tables, identity view and migrations

Status: accepted · Date: 2026-12-18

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

- **Sort key.** `event_name` comes before the date. This is the key called K3 in the benchmark below. The key was chosen on bytes read, which both runs support; a gain in time is not confirmed. Funnel queries filter on a few event names. With this key the single-environment 3-step funnel read 5.6 MB at 10M rows against 50.8 MB with the date-first key (K1), and 39.8 MB against 102.0 MB at 100M rows. The advantage shrank with scale: funnels read 6.9 to 10.1 times less than with K1 at 10M, and 2.6 to 3.7 times less at 100M. At neither scale did elapsed times separate the keys reliably. Retention reads the same with both keys. `environment` stays in the key so that the per-environment filter of ADR-0003 is index-assisted; without it (K2) a per-environment retention query read about 25% more at both scales (130.3 MB instead of 104.5 MB at 10M, 1,330.8 MB instead of 1,064.6 MB at 100M). The price is size: settled, K3 stores 12% more than K1 at 10M (539.6 MB against 482.8 MB compressed) and 5% more at 100M (5.52 GB against 5.24 GB).
- **No separate `PRIMARY KEY`.** The primary index is the whole sort key, including the `event_id` UUID at the end. A shorter primary key measured no better (see the primary key comparison below).
- **Monthly partitions** stay, for retention by dropping whole partitions, not for speed. Queries that read without a dedupe mode showed no partition cost. Plain `FINAL` did cost more on the partitioned tables: at 100M rows a settled trend query took 1.2 to 1.8 s with `FINAL` on the partitioned candidates, against 0.12 s on the unpartitioned one. The setting `do_not_merge_across_partitions_select_final = 1` removes that cost (see the results), so it is part of this decision:
  - **Rule.** Every read that deduplicates with `FINAL` sets `do_not_merge_across_partitions_select_final = 1`. This applies to the report-spec layer and to reads made at ingest time.
  - **Why it is safe.** Rows collapse only when their full sort key is identical. The key contains `toDate(timestamp)`, and the partition is `toYYYYMM(timestamp)`, so duplicates always fall in the same partition, and merging only within partitions returns the same answer.
  - **Limit.** The setting stays valid only while the sort key fixes the partition, that is while it contains the date (or the timestamp) that the partition key is computed from. Any change to the sort key or the partition key must re-check this before the setting is kept.
- **Batch-span risk.** ClickHouse rejects a whole insert block whose rows fall into more than 100 partitions (`max_partitions_per_insert_block`, default 100, which throws by default). Client timestamps are never clamped (ADR-0001), so one batch with timestamps spread over more than 100 months is rejected whole, and skewed client clocks scatter small parts into old partitions. Ingest must handle both: split or reject such batches before insert, and not let one bad timestamp fail a whole batch.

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
- Until parts merge, readers choose one of three read modes: none, `FINAL`, or `LIMIT 1 BY` on the sort key ordered by `received_at` descending. All three were measured (results below), and `FINAL` also with `do_not_merge_across_partitions_select_final = 1`. `FINAL` is always used with that setting (see Events table). `LIMIT 1 BY` is not a usable read mode for retention or event counts at 100M rows on the benchmark hardware: it took about 12 to 18 s and ran out of memory on several settled queries. Distinct-user counts (funnels, retention) are not affected by duplicates. Event counts (trends) over-count on unmerged data without a dedupe mode. The report-spec layer chooses the mode per report.

### Identity

This extends ADR-0003.

- `identity_links_mv` (`sql/0003`) feeds `identity_links` (`sql/0002`), an `AggregatingMergeTree` keyed by `(project_id, environment, anonymous_id, distinct_id)` that keeps only `min` of the first link timestamp (`first_linked_at`). It stores no event counter, so resent events and a backfill or repartition that re-inserts events cannot change it.
- `identity_mapping` (`sql/0005`) is a view. It resolves first link wins per `(project_id, environment, anonymous_id)` with `argMin(distinct_id, (first_linked_at, distinct_id))`, so equal timestamps go to the smaller `distinct_id`, and reports `conflicting_ids`, the number of other `distinct_id`s linked to the same `anonymous_id`. It leaves out links listed in `identity_overrides` (`sql/0004`). Suppressing the winning link promotes the next link; nothing is deleted.
- **Links stay in their environment.** `identity_links`, `identity_overrides` and `identity_mapping` carry `environment`, and resolution joins on it with `project_id` and `anonymous_id`. A development or staging key therefore cannot change how production events resolve.
- **Self-links create no link.** A link requires `anonymous_id` and `distinct_id` both non-empty and different. SDKs send `distinct_id = anonymous_id` for anonymous events. Without this rule that self-link would be the earliest link, would win, and the later login link would never resolve the pre-login events.
- **Resolution needs `join_use_nulls = 1`.** Resolution queries must set `join_use_nulls = 1`, or test for the empty string explicitly. With the default `join_use_nulls = 0`, `LEFT JOIN` and `ANY LEFT JOIN` return an empty string for unmatched rows, so `coalesce(m.distinct_id, e.distinct_id)` silently resolves every unlinked user to the empty string.
- **Join form.** At 10M and 100M rows, a plain `LEFT JOIN`, an `ANY LEFT JOIN` and a `complex_key_hashed` dictionary lookup gave the same answers as the reference. Plain and `ANY` joins were indistinguishable in time and memory. At 10M the dictionary was faster by 14 to 25 ms; at 100M on settled K3 the dictionary queries took 208 and 224 ms against 416 to 560 ms for the joins, with 65 to 100 MB of peak query memory against about 230 MB. The dictionary itself held 234.9 MB of server memory for 1,156,068 links (results below). No form is fixed yet; a dictionary needs a refresh policy, because the mapping changes with every new link. These timings were measured on the previous shape of the view (see Benchmark method and caveats).
- **Edge-case rules.** The tie-breaker, late links and conflict reporting are decided in the amended ADR-0003 (Identity section) and tested: equal timestamps go to the smaller `distinct_id`; a late link with an earlier timestamp takes over, and the mapping is the same for every insert order, before and after merges; duplicate retries of a link event change neither the winner nor `conflicting_ids`. An earlier shape of the view also reported an event count per conflict, which every insert inflated; it was removed together with the counter in `identity_links`.

### Migrations

- **Runner.** A small TypeScript runner in the repository (`src/migrate.ts`, CLI `src/cli.ts` with `up`, `status` and `reset`), not an external tool.
- **Forward-only.** There are no down migrations; a rollback is a new migration.
- **Files.** Each `.sql` file holds one statement and is named `NNNN_name.sql` (enforced by `src/sql-files.ts`: four digits, lower-case snake case, unique number).
- **Idempotent DDL.** A lint test (`src/migration-lint.test.ts`) allows only guarded forms: `CREATE ... IF NOT EXISTS`, `DROP ... IF EXISTS`, and `ALTER TABLE` sub-commands with `IF [NOT] EXISTS`. Anything else fails, as does more than one statement in a file.
- **Checksums.** The sha256 checksum of each file is recorded in `schema_migrations`. A changed applied file fails the run before anything is applied, and so does an applied file that has gone missing.
- **Lock.** An expiring lock row in `schema_migrations_lock`. The TTL is 10 minutes (`DEFAULT_LOCK_TTL_MS`, overridable through the `lockTtlMs` option) and the lock is never renewed. ClickHouse has no transactions or advisory locks, so the lock is a best-effort mutual exclusion built on insert-then-read: a runner inserts its row, and holds the lock if its row is the earliest live one. A narrow race remains, because two inserts can commit in a different order than their timestamps. Re-checking ownership before each statement and again before recording it narrows the race. The worst case is one idempotent statement running twice and, rarely, a duplicate bookkeeping row, which the runner and `status` tolerate because they treat applied names as a set. A statement that runs longer than the TTL still succeeds but is not recorded; running `up` again records it.
- **Reset.** `reset` drops and recreates the database, then applies every migration. It is always refused when `NODE_ENV=production`. Otherwise the database name must be `baliset` or `baliset_test_` followed by letters, digits and underscores, and the host must be `localhost`, `127.0.0.1` or `::1`. `--allow-non-local` overrides only the name and host checks, never the production check. The databases `default`, `system`, `information_schema` and `INFORMATION_SCHEMA` are always refused (compared case-insensitively), so a URL without a database name never resets `default`.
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

Three runs are recorded: the 10M run with all candidates (this section), a 10M partition comparison on the chosen key, and a 100M run with all candidates (both below). All MB and GB figures are 10^6 bytes, read from `system.query_log` (first warm run). Times are the warm median in milliseconds.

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

**Partitioning on K1.** This run compared partitions on the date-first key K1, not on the chosen key; the comparison on K3 follows in its own section. On settled data without a dedupe mode, K1 and K1 without partitions read the same and ran within noise (tables above). With `FINAL`, the partitioned table cost more. On settled data the unpartitioned table holds a single part, and `FINAL` on it read the same as no mode for retention and trend (75.0 against 50.8 MB for the 3-step funnel). The partitioned table holds one part per month, and `FINAL` read more:

- funnel, 3 steps, `_env`: 121.1 MB / 63 ms partitioned against 75.0 MB / 44 ms unpartitioned;
- retention, 7 days, `_env`: 169.2 MB / 136 ms against 103.8 MB / 65 ms;
- trend, `_allenv`: 211.0 MB / 169 ms against 53.3 MB / 20 ms.

On unmerged data `FINAL` on K1 was 1.4 to 1.5 times slower than on K1 without partitions (361 against 236 ms, 367 against 257 ms, and 421 against 303 ms for the same three queries). This run did not measure `do_not_merge_across_partitions_select_final`; the K3 comparison below does.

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

### Partition comparison on K3 (10M rows)

A separate 10M run (same generator, seed and parameters) loaded K3 with monthly partitions and K3 without partitions, settled both, and measured no dedupe mode, `FINAL`, and `FINAL` with `do_not_merge_across_partitions_select_final = 1`. All 78 measurements equalled the reference. MB read / warm median ms:

| query                        | partitioned, none | partitioned, `FINAL` | partitioned, `FINAL` + setting | unpartitioned, none | unpartitioned, `FINAL` |
| ---------------------------- | ----------------- | -------------------- | ------------------------------ | ------------------- | ---------------------- |
| funnel, 3 steps, `_env`      | 5.6 / 14          | 10.9 / 21            | 5.9 / 12                       | 4.5 / 17            | 4.5 / 18               |
| funnel, 5 steps, `_env`      | 5.8 / 16          | 11.9 / 20            | 6.6 / 12                       | 4.2 / 12            | 4.2 / 11               |
| funnel, 3 steps, `_allenv`   | 11.1 / 18         | 23.4 / 32            | 14.2 / 19                      | 6.2 / 17            | 8.1 / 17               |
| retention, 7 days, `_env`    | 104.5 / 83        | 169.2 / 170          | 104.5 / 81                     | 103.8 / 88          | 103.8 / 97             |
| retention, 7 days, `_allenv` | 127.1 / 95        | 211.0 / 198          | 127.4 / 97                     | 126.7 / 97          | 126.7 / 112            |
| trend, `_env`                | 45.4 / 15         | 169.2 / 109          | 45.4 / 14                      | 45.1 / 18           | 45.1 / 13              |
| trend, `_allenv`             | 53.6 / 23         | 211.0 / 128          | 53.6 / 14                      | 53.3 / 18           | 53.3 / 13              |

- Without a dedupe mode the partitioned and unpartitioned tables read within a few MB of each other and ran within noise.
- Plain `FINAL` on the partitioned table read up to 4 times as much and, for trends, ran 8 to 10 times slower than on the unpartitioned table.
- With the setting, the partitioned table read and ran like the unpartitioned one. The funnels still read 1.4 to 6.1 MB more, a few milliseconds at most.
- Settled stored size at 10M rows: partitioned K3 539.6 MB compressed (1,504.8 MB uncompressed), unpartitioned K3 547.5 MB (1,500.3 MB), so the partitioned table was 1.5% smaller.
- Merge time and merge memory were not compared between the partitioned and unpartitioned tables. The run measured only the wait for merges before the settled state (8 ms) and the insert-time memory peak (511 MB partitioned, 458 MB unpartitioned, both loaded unmerged, with 63 parts in 3 partitions against 21 parts in one).
- Reproduce with `mise run bench:clickhouse:partitions`.

### Primary key comparison on K3 (10M rows)

Question: does a shorter `PRIMARY KEY`, a prefix of the sort key, work as well as the whole sort key? A 10M run (same generator, seed and parameters) compared K3 with K3 declared with `PRIMARY KEY (project_id, environment, event_name, toDate(timestamp))`, without `distinct_id` and `event_id`. Both were settled, and measured with no dedupe mode and with `FINAL` plus `do_not_merge_across_partitions_select_final = 1`. All 52 measurements equalled the reference. This comes from the 10M run only; 100M was not run for this comparison.

- Bytes read were identical for every query in both read modes. Warm medians were within noise, for example the 3-step `_env` funnel 14 ms against 21 ms, `_env` retention 88 against 96 ms, and `_allenv` trend 17 against 17 ms.
- The primary index on disk (`primary_key_size`, summed over active parts) was 35,786 bytes for K3 and 6,860 bytes for the prefix key. Marks were 1,226 for both, and the compressed table size was identical (539,588,632 bytes).
- The in-memory figure (`primary_key_bytes_in_memory`) was 27,316 bytes for both. It did not differ in this ClickHouse version, so the benchmark tables report it next to the on-disk size.
- A straight-line projection of the on-disk index to 100M rows is about 0.36 MB against 0.07 MB. This is a projection, not a measurement.
- The index is tiny either way and pruning did not change, so there is nothing to gain from a shorter primary key.
- Decision: keep the whole sort key as the primary key and do not change the table.
- Reproduce with `mise run bench:clickhouse:pk`.

### Benchmark results (100M rows)

The 100M run used the same candidates, queries and seed, with 5,000,000 requested users and the read modes none, `FINAL`, `FINAL` with `do_not_merge_across_partitions_select_final = 1`, and `LIMIT 1 BY`. It loaded 100,000,000 unique events plus 2,004,354 retry rows, 1,156,068 identity links and 2,893,502 distinct users. Unmerged, each partitioned candidate held 205 parts per partition. The run made 416 measurements: 384 equalled the reference, 8 were labelled over-counts, and 24 failed on memory limits (listed below). No result disagreed with the reference.

Stored size (compressed MB):

| table                 | as loaded, 102,004,354 rows | settled, 100,000,000 rows |
| --------------------- | --------------------------: | ------------------------: |
| K1                    |                      4756.9 |                    5243.9 |
| K1 without partitions |                      4748.7 |                    5244.0 |
| K2                    |                      5216.2 |                    5549.5 |
| K3                    |                      5106.9 |                    5523.3 |
| reference             |                      3819.3 |                    3819.3 |

That is 46.6 to 51.1 bytes per stored row as loaded and 52.4 to 55.5 bytes per row settled, against 38.2 for the reference. At 10M the settled candidates took 48.3 to 54.7 bytes per row. The settled tables were larger than the tables as loaded at both scales, although they hold fewer rows; the benchmark does not explain why.

Settled tables at 100M, no dedupe mode, MB read / warm median ms:

| query                        | K1            | K1 without partitions | K2            | K3            |
| ---------------------------- | ------------- | --------------------- | ------------- | ------------- |
| funnel, 3 steps, `_env`      | 102.0 / 115   | 103.1 / 126           | 49.4 / 170    | 39.8 / 106    |
| funnel, 5 steps, `_env`      | 118.7 / 118   | 120.8 / 120           | 43.1 / 124    | 36.4 / 128    |
| funnel, 3 steps, `_allenv`   | 194.2 / 204   | 186.2 / 170           | 48.3 / 136    | 53.2 / 135    |
| retention, 7 days, `_env`    | 1064.6 / 1096 | 1064.1 / 921          | 1330.8 / 1534 | 1064.6 / 1074 |
| retention, 7 days, `_allenv` | 1299.4 / 1074 | 1299.0 / 1057         | 1299.4 / 1311 | 1299.4 / 2222 |
| trend, `_env`                | 452.2 / 115   | 452.0 / 137           | 565.2 / 379   | 452.2 / 121   |
| trend, `_allenv`             | 533.8 / 131   | 533.7 / 134           | 533.8 / 130   | 533.8 / 144   |

- **Sort key.** Funnels read 2.6 to 3.7 times less with K3 than with K1, and 2.1 to 4.0 times less with K2; at 10M the factor was 6.9 to 10.1 for K3. Retention reads the same on K1 and K3. Elapsed times do not separate the keys: the same query on the same table varied between runs, and some medians contradict the bytes read (the K3 all-environment retention took 2,222 ms with no dedupe mode and 1,229 ms with `FINAL` and the setting, for the same 1,299.4 MB). No timing advantage is claimed for K3.

**Partitions and `FINAL` at 100M.** Settled, MB read / warm median ms with plain `FINAL`, then with the setting:

| query                        | mode              | K1            | K2            | K3            | K1 without partitions |
| ---------------------------- | ----------------- | ------------- | ------------- | ------------- | --------------------- |
| retention, 7 days, `_env`    | `FINAL`           | 1694.6 / 1383 | 2117.5 / 2054 | 1694.6 / 2413 | 1064.1 / 960          |
| retention, 7 days, `_env`    | `FINAL` + setting | 1064.8 / 1293 | 1330.8 / 1237 | 1064.8 / 1386 | 1064.1 / 1114         |
| retention, 7 days, `_allenv` | `FINAL`           | 2117.5 / 2602 | 2086.1 / 2406 | 2117.4 / 3211 | 1299.0 / 1336         |
| retention, 7 days, `_allenv` | `FINAL` + setting | 1299.4 / 1146 | 1299.4 / 1686 | 1299.4 / 1229 | 1299.0 / 1200         |
| trend, `_env`                | `FINAL`           | 1694.6 / 1656 | 2117.5 / 1196 | 1694.6 / 1417 | 452.0 / 118           |
| trend, `_env`                | `FINAL` + setting | 452.2 / 143   | 565.2 / 230   | 452.2 / 116   | 452.0 / 142           |
| trend, `_allenv`             | `FINAL`           | 2117.5 / 1175 | 2086.1 / 1806 | 2117.4 / 1274 | 533.7 / 122           |
| trend, `_allenv`             | `FINAL` + setting | 533.8 / 159   | 533.8 / 127   | 533.8 / 134   | 533.7 / 124           |

The 10M pattern holds: plain `FINAL` on the partitioned tables read 1.7 to 2.1 GB for trends and took 1.2 to 1.8 s, against 0.12 s on the unpartitioned table; with the setting the partitioned tables read 0.45 to 0.57 GB and took 0.12 to 0.23 s.

**Read modes on K3 at 100M**, warm median ms for none / `FINAL` / `FINAL` + setting / `LIMIT 1 BY` ("memory" means the query failed on a memory limit):

| query                        | settled                     | unmerged                      |
| ---------------------------- | --------------------------- | ----------------------------- |
| funnel, 3 steps, `_env`      | 106 / 189 / 113 / 969       | 363 / 2004 / 1869 / 1073      |
| funnel, 5 steps, `_env`      | 128 / 138 / 81 / 569        | 344 / 3255 / 2478 / 869       |
| retention, 7 days, `_env`    | 1074 / 2413 / 1386 / 15751  | 919 / 11869 / 8252 / 20421    |
| retention, 7 days, `_allenv` | 2222 / 3211 / 1229 / memory | 1066 / 13996 / 12226 / memory |
| trend, `_env`                | 121 / 1417 / 116 / 14144    | 279 / 9262 / 5015 / 19827     |
| trend, `_allenv`             | 144 / 1274 / 134 / memory   | 249 / 11350 / 8477 / memory   |

- **`LIMIT 1 BY`** took 11.9 to 18.1 s on settled retention and trend queries across the candidates, with up to 4,955 MB of peak memory, and failed on 7 settled combinations: the all-environment retention on K1, K3 and K1 without partitions, the all-environment trend on the same three, and the single-environment retention on K2. It is not a viable read mode on this hardware at this scale.
- **Unmerged data.** 17 unmerged combinations failed on memory: 10 with `LIMIT 1 BY` (every all-environment retention and trend, and the single-environment trend on K1 and K2), 3 with `FINAL` and 4 with `FINAL` and the setting. With about 205 parts per partition, `FINAL` on retention and trend took 3.6 to 14.2 s and up to 4,178 MB of memory even where it succeeded; the setting helped less than on settled data. Some failures hit the server-wide limit of 7.05 GiB rather than the per-query limit of 5,000,000,000 bytes set by the harness, so whether a query fails also depends on what else holds memory at the time (two of the failures were `FINAL` with the setting on the unpartitioned table, where the setting changes nothing).
- **Over-counting.** As at 10M, the 8 over-counts are the trend queries without a dedupe mode on unmerged data, on all four candidates: 628,220 extra events for the all-environment trend and 502,800 for the single-environment trend.
- **Identity.** On settled K3 without a dedupe mode, warm median ms for no identity / `LEFT JOIN` / `ANY LEFT JOIN` / dictionary: 106 / 489 / 431 / 208 for the 3-step funnel and 128 / 560 / 416 / 224 for the 5-step funnel. Both joins peaked at about 230 MB of query memory, the dictionary queries at 65 to 100 MB. The dictionary held 1,156,068 keys in 234,877,160 bytes of server memory. On unmerged K3 the forms were 363 / 708 / 3,084 / 426 and 344 / 561 / 672 / 448 ms; the 3,084 ms `ANY LEFT JOIN` median comes from warm runs of 18,095, 3,084 and 598 ms, so it is noise, not a property of the join. Plain and `ANY` joins do not separate. Without a dedupe mode, the dictionary was faster than both joins on every candidate when settled, and on all but one unmerged (K2, 3-step funnel, whose warm runs ranged from 556 to 3,337 ms), but it costs server memory that grows with the number of links.

### Benchmark method and caveats

- **Generator.** The generator (`bench/generator.ts`) is seeded. The 10M run used seed 42 with these parameters:
  - 20 projects with zipf-skewed sizes, 2 or 3 environments each, and 50 event names with skewed frequencies;
  - 500,000 requested users, 90 days from 2026-09-01, so three monthly partitions;
  - link density 0.4, retry share 0.02, funnel share 0.15, returning share 0.4.

  It produced 10,000,000 unique events plus 200,374 retry rows (about 2%), 115,857 identity links and 289,813 distinct users. The 100M run used the same parameters with 5,000,000 requested users.

- **Tables and states.** Five tables: K1, K2, K3, K1 without partitions, and the reference. Each candidate was measured in two merge states:
  - "Settled": `OPTIMIZE FINAL`, then waiting until no merges ran. The harness retries `OPTIMIZE FINAL` when it cannot run or hits a memory limit, and checks that each table ends with one part per partition and the expected row count. At 100M it needed those retries: one attempt hit the server memory limit, one was refused because background merges already used more memory than allowed, and one timed out waiting for running merges.
  - "Unmerged": never merged, with every 500,000-row insert batch spanning all partitions, which gave 21 parts per partition at 10M and 205 at 100M. This is a worst case for duplicates and part counts, not a model of real ingest.
- **Queries.** Three read modes, and three identity forms on the identity funnels.
- **Identity view shape.** The identity timings at 10M and 100M were measured on an earlier shape of `identity_links` and `identity_mapping`, which had no `environment`, carried an event counter (summed per link and again per `anonymous_id`) and had no tie-breaker on equal timestamps. They were not re-measured with the current shape in `sql/0002` and `sql/0005`.
- **Reference answers.** They are computed on the reference table, and the three identity forms had to agree there before any timing ran. Every measured result was compared with them; a mismatch fails the run, except over-counts on unmerged data without a dedupe mode, which are recorded. At 10M all 312 measurements passed: 304 equalled the reference and 8 were labelled overcounts. At 100M, 384 of 416 equalled the reference, 8 were labelled overcounts and 24 failed on memory limits; the partition comparison passed all 78.
- **Timing.** Each query had one cold run, after dropping the mark, uncompressed and query condition caches, then 3 warm runs; the median of the warm runs is reported. Bytes read and memory come from the query log. The execution order is a seeded random shuffle.
- **Hardware.** ClickHouse 25.8.33.6 in Docker on a laptop host, with 2 logical cores and 7.8 GiB of memory visible to the server, sharing the host with other containers. The OS page cache is not dropped on cold runs. Timings on this host are noisy: at 100M the three warm runs of one query on one table ranged from 598 to 18,095 ms. Each query ran with a limit of 5,000,000,000 bytes of memory (set by the harness) under the server's own limit of 7.05 GiB.
- **Counters.** `read_rows` is not comparable across read modes: `FINAL` can report more rows than the table holds.
- **Batch size.** A first 100M load attempt with 1,000,000-row insert batches exhausted the server's memory after about 17 million rows, so the default batch is 500,000 rows from 10M rows up.
- **Duration.** The 100M load took about 1.5 hours. The 100M measurement run took about 5.5 hours on 2 cores: about 2 hours of unmerged queries, about 3 hours of merging to the settled state, and the settled queries.
- **Opt-in parts of the harness.** The read mode `final_nmp` (`FINAL` with `do_not_merge_across_partitions_select_final = 1`) and the candidate `events_k3_nopart` (K3 without partitions) run only when named in `--modes` and `--candidates`. The mise task `bench:clickhouse:partitions` runs the K3 partition comparison.
- **Scope.** The results show relative cost, not production sizing.
- **Reproduce** the 10M run with `mise run bench:clickhouse -- all --rows 10000000 --seed 42 --database baliset_bench_10m --query-timeout 600 --warm-runs 3`. The 100M run loads and measures in two steps: `mise run bench:clickhouse -- generate-and-load --rows 100000000 --batch-size 500000 --database baliset_bench_100m`, then `mise run bench:clickhouse -- run --database baliset_bench_100m --query-timeout 900 --warm-runs 3 --modes none,final,final_nmp,limit1by`. The JSON and markdown results go to `packages/clickhouse/bench/out/`, which is git-ignored.

### ClickHouse agent skill rules

These rules come from the `clickhouse-best-practices` skill (ADR-0007).

**Rules that changed the design:**

- `schema-pk-prioritize-filters` and `schema-pk-filter-on-orderby`: the key leads with the columns every report filters on. After measurement the key moved from date-first to `event_name`-first.
- `schema-types-avoid-nullable`: no `Nullable` columns; defaults mean absent, and the drift test enforces it.
- `schema-partition-lifecycle`, `schema-partition-query-tradeoffs` and `schema-partition-start-without`: partitioning is for lifecycle, so the benchmark compared K1 and then K3 with and without monthly partitions instead of assuming either, which found the `FINAL` cost and led to the `do_not_merge_across_partitions_select_final` rule.
- `query-join-use-any` and `query-join-consider-alternatives`: `ANY LEFT JOIN` and a dictionary were measured beside the plain join for identity resolution. The dictionary caveat applies: keys must be unique, and the mapping view returns one row per `(project_id, environment, anonymous_id)`.

**Rules that only confirmed it:**

- `schema-pk-cardinality-order`: the low-cardinality columns lead and `event_id` is last.
- `schema-types-lowcardinality`: `LowCardinality` for `environment` and `event_name`.
- `schema-json-when-to-use`: `JSON` only for open-ended properties and context.
- `insert-optimize-avoid-final`: `FINAL` in `SELECT` is acceptable, but it was measured beside `LIMIT 1 BY` and no mode. `OPTIMIZE FINAL` appears only in the benchmark's settle step, never in the product.

**Rule deliberately not followed:**

- `query-join-null-handling` recommends `join_use_nulls = 0`. Identity resolution needs `join_use_nulls = 1`, because the empty string is ambiguous there (see Identity).

## Alternatives

- **K1, date before `event_name`** (the earlier hypothesis). Rejected: it is 12% smaller at 10M and 5% smaller at 100M, but funnels read 6.9 to 10.1 times more data at 10M and 2.6 to 3.7 times more at 100M.
- **K2, no `environment` in the key.** Rejected: it gives a similar funnel gain, but per-environment queries scan about 25% more (retention `_env` 130.3 MB against 104.5 MB at 10M, 1,330.8 MB against 1,064.6 MB at 100M), and the environment filter of ADR-0003 is no longer index-assisted.
- **No partitioning.** Rejected: queries without a dedupe mode showed no cost from partitions, and `do_not_merge_across_partitions_select_final = 1` removes the `FINAL` cost at 10M and 100M, while without partitions retention would need row deletes or a table rebuild.
- **Monthly partitions with plain `FINAL`.** Rejected: on settled data plain `FINAL` read up to 4 times more and, for trends, ran 5 to 14 times slower than with the setting (8 to 9 times at 10M).
- **`LIMIT 1 BY` as the dedupe read mode.** Rejected: at 100M it took about 12 to 18 s on retention and trend queries and failed on memory for several of them.
- **Insert-level dedupe** (`insert_deduplication_token` or `non_replicated_deduplication_window`). Rejected: retries from offline queues arrive in different batches, possibly much later, so a bounded insert window does not cover them, and merge-time dedupe on the sort key is needed anyway.
- **`clickhouse-migrations` (npm, MIT, TypeScript).** Rejected: a small project, and the guarantees needed here (checksum drift, an expiring lock, the reset guard, the idempotence lint) would still need code around it. The in-repository runner is a few hundred lines with no new dependency.
- **Goose or golang-migrate.** Rejected: both are Go binaries, a second toolchain beside pnpm and mise, and neither provides the reset guard or the idempotence lint.
- **Down migrations.** Rejected: most ClickHouse DDL cannot be reversed without losing data, so a rollback is a new forward migration.
- **`Replicated*` engines and `ON CLUSTER` from the start.** Rejected: the default deployment is a single node, and the conversion steps above are documented instead.

## Consequences

- Ingest must keep the retry invariant (identical `event_id`, `event_name`, `distinct_id` and timestamp date), and must handle batches that span more than 100 months or carry skewed timestamps.
- The report-spec layer picks a read mode per report. Distinct-user reports can read without a dedupe mode; event counts need `FINAL` until parts merge.
- Every `FINAL` read, in the report-spec layer and at ingest time, sets `do_not_merge_across_partitions_select_final = 1`. A change to the sort key or the partition key must re-check that duplicates still cannot span partitions before keeping the setting.
- Merges must keep up with ingest. With about 205 parts per partition at 100M rows, deduplicating reads were slow and 17 of them ran out of memory, so ingest batching, merge capacity and part counts need monitoring, and an operator needs a way to see when parts pile up.
- The sort key was chosen on bytes read. Its effect on elapsed time is unconfirmed: the 10M and 100M runs did not separate the keys by time on this hardware.
- Resolution queries must set `join_use_nulls = 1` or test for the empty string.
- A local database migrated before the sort-key change must be reset once (`reset`): `0001_events.sql` changed before release, so its recorded checksum no longer matches. The same holds for a database migrated before `environment` was added to the identity objects (`0002` to `0005`). Ingest answers 503 until it is, since the identity tables and view there have no `environment` column.
- Open follow-ups:
  - Run the benchmark at 1B rows (optional).
  - Re-run the key and partition timings on quieter, larger hardware, to see whether the read-volume advantage of the key turns into time.
  - Decide JSON, a map or hot columns for `properties`.
  - Retention defaults and erasure latency remain open, as in ADR-0003.
