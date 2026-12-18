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

### Run the ClickHouse benchmark at 1B rows

**What:** Run the generator and benchmark at 1B rows on a machine with enough disk and time, and add the results to ADR-0008 or a follow-up note.

**Why:** The #17 benchmark requires 10M and 100M rows only, so effects that appear only at billion-row scale (merge behaviour, index pruning) stay unmeasured unless someone owns the run.

**Context:** The generator takes a row count, so this is a parameter change plus an environment. The 100M run measured 46.6 to 51.1 compressed bytes per stored row for the candidate tables as loaded and 52.4 to 55.5 bytes per row settled (38.2 for the reference). Projected linearly, 1B rows need about 52 to 56 GB per candidate table settled, about 250 GB for the four candidates and the reference together, plus free space for merges; the earlier estimate of 100 to 150 GB was too low. Expect long runs: at 100M on 2 cores the measurement run took about 5.5 hours, and `LIMIT 1 BY` and `FINAL` on unmerged data ran out of memory on a 7.8 GiB server, so use a larger server or drop those combinations.

**Effort:** M
**Priority:** P3
**Depends on:** Nothing; the 100M run is recorded in ADR-0008.

### Benchmark a PRIMARY KEY prefix of the events sort key

**What:** Benchmark the events table with a `PRIMARY KEY` that is a prefix of its sort key (for example without `distinct_id` and `event_id`), against the current table where the primary index holds the whole sort key.

**Why:** The primary index now includes the `event_id` UUID at the end of the key, which adds index memory; whether a shorter primary key prunes as well is unmeasured. The #17 benchmark did not measure a shorter primary key.

**Context:** The sort key and its reasons are in ADR-0008. A `PRIMARY KEY` change needs a table rebuild once data exists, so measure before release if possible. The benchmark candidates are in `packages/clickhouse/bench/candidates.ts`.

**Effort:** S
**Priority:** P3
**Depends on:** Nothing; the 100M run in ADR-0008 gives the baseline at the same scale.

### Re-run key and partition timings on quieter, larger hardware

**What:** Re-run the sort-key candidates (K1, K2, K3) and the partition comparison (K3 with plain `FINAL`, with `do_not_merge_across_partitions_select_final = 1`, and unpartitioned) at 100M rows on a dedicated server with more cores and memory, with more warm runs.

**Why:** ADR-0008 chose the events sort key on bytes read. At 10M and 100M on a shared 2-core, 7.8 GiB host the elapsed times were too noisy to separate the keys (the same query on the same table varied from 598 to 18,095 ms between warm runs), so whether the read-volume advantage of K3 turns into time is unconfirmed. The same host could not run `LIMIT 1 BY` or unmerged `FINAL` on all queries without running out of memory.

**Context:** The results and method are in ADR-0008. The 100M commands are in its benchmark section; `mise run bench:clickhouse:partitions` runs the 10M partition comparison; at 100M, run `bench:clickhouse` with the same `--candidates` and `--modes` flags. Record the hardware and the spread of the warm runs, not only the median.

**Effort:** M
**Priority:** P3
**Depends on:** A machine that is not shared with other workloads.
