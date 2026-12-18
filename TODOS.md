# TODOS

## Identity

### Amend ADR-0003 for identity edge cases

**What:** Amend ADR-0003 so link resolution has a deterministic tie-breaker on `(timestamp, event_id)`, a defined handling of late links with an earlier timestamp, and conflict counts computed at read time from deduplicated events.

**Why:** The ClickHouse tables work (#17) builds the identity materialised view exactly as ADR-0003 specifies and only tests and records three gaps: resent events can double-count conflicts, a late earlier link can change which link was first, and equal timestamps have no tie-breaker.

**Context:** The tests added in #17 show the actual behaviour; start from the identity section of ADR-0008, which records the table design and benchmark results. ADR-0008 also records two related points the amendment should carry into ADR-0003: the self-link rule (an event whose `anonymous_id` equals its `distinct_id`, as SDKs send for anonymous events, creates no link, otherwise that self-link would win first and stop the later login from resolving pre-login events), and that the view counts every insert, so a backfill or repartition that re-inserts events double counts link events. The amendment may change the shape of the identity view.

**Effort:** M
**Priority:** P2
**Depends on:** The ClickHouse tables and migration tooling story (#17) merged, with its identity tests and results.

## Benchmark

### Run the ClickHouse benchmark at 100M rows

**What:** Run the generator and benchmark at 100M rows and add a 100M section to ADR-0008 next to the 10M results.

**Why:** #17 requires 10M and 100M rows. Only the 10M run is recorded: at 10M the sort-key gain shows as read volume (funnels read about 6 MB with the chosen key against about 51 MB with the date-first key) but not yet as time, and `FINAL` cost more on the partitioned table. 100M is where both should show whether they turn into time.

**Context:** Use the default `--batch-size` (500,000); a first 100M load attempt with 1,000,000-row batches exhausted the memory of the dev server (7.8 GiB). Load and run in two steps (`generate-and-load`, then `run`) into `baliset_bench_100m`, without `--drop-after`, and copy the result JSON and markdown out of `packages/clickhouse/bench/out/`. Check the stored sizes, the partitioning cost under `FINAL`, and the identity join forms against the 10M numbers in ADR-0008.

**Effort:** M
**Priority:** P2
**Depends on:** The ClickHouse tables and migration tooling story (#17) merged with the generator and benchmark.

### Run the ClickHouse benchmark at 1B rows

**What:** After the 100M run is recorded, run the generator and benchmark at 1B rows on a machine with enough disk and time, and add the results to ADR-0008 or a follow-up note.

**Why:** The #17 benchmark requires 10M and 100M rows only, so effects that appear only at billion-row scale (merge behaviour, index pruning) stay unmeasured unless someone owns the run.

**Context:** The generator takes a row count, so this is a parameter change plus an environment. Disk use at 1B across the candidate tables is an unmeasured estimate of 100 to 150 GB; use the measured bytes per row from the 10M and 100M runs first.

**Effort:** M
**Priority:** P3
**Depends on:** The 100M benchmark run recorded in ADR-0008.

### Benchmark a PRIMARY KEY prefix of the events sort key

**What:** Benchmark the events table with a `PRIMARY KEY` that is a prefix of its sort key (for example without `distinct_id` and `event_id`), against the current table where the primary index holds the whole sort key.

**Why:** The primary index now includes the `event_id` UUID at the end of the key, which adds index memory; whether a shorter primary key prunes as well is unmeasured. The #17 benchmark did not measure a shorter primary key.

**Context:** The sort key and its reasons are in ADR-0008. A `PRIMARY KEY` change needs a table rebuild once data exists, so measure before release if possible. The benchmark candidates are in `packages/clickhouse/bench/candidates.ts`.

**Effort:** S
**Priority:** P3
**Depends on:** The 100M benchmark run, so the comparison uses the same scale.
