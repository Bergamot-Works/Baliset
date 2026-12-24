# TODOS

## Benchmark

### Run the ClickHouse benchmark at 1B rows

**What:** Run the generator and benchmark at 1B rows on a machine with enough disk and time, and add the results to ADR-0008 or a follow-up note.

**Why:** The #17 benchmark requires 10M and 100M rows only, so effects that appear only at billion-row scale (merge behaviour, index pruning) stay unmeasured unless someone owns the run.

**Context:** The generator takes a row count, so this is a parameter change plus an environment. The 100M run measured 46.6 to 51.1 compressed bytes per stored row for the candidate tables as loaded and 52.4 to 55.5 bytes per row settled (38.2 for the reference). Projected linearly, 1B rows need about 52 to 56 GB per candidate table settled, about 250 GB for the four candidates and the reference together, plus free space for merges; the earlier estimate of 100 to 150 GB was too low. Expect long runs: at 100M on 2 cores the measurement run took about 5.5 hours, and `LIMIT 1 BY` and `FINAL` on unmerged data ran out of memory on a 7.8 GiB server, so use a larger server or drop those combinations.

**Effort:** M
**Priority:** P3
**Depends on:** Nothing; the 100M run is recorded in ADR-0008.

### Re-run key and partition timings on quieter, larger hardware

**What:** Re-run the sort-key candidates (K1, K2, K3) and the partition comparison (K3 with plain `FINAL`, with `do_not_merge_across_partitions_select_final = 1`, and unpartitioned) at 100M rows on a dedicated server with more cores and memory, with more warm runs.

**Why:** ADR-0008 chose the events sort key on bytes read. At 10M and 100M on a shared 2-core, 7.8 GiB host the elapsed times were too noisy to separate the keys (the same query on the same table varied from 598 to 18,095 ms between warm runs), so whether the read-volume advantage of K3 turns into time is unconfirmed. The same host could not run `LIMIT 1 BY` or unmerged `FINAL` on all queries without running out of memory.

**Context:** The results and method are in ADR-0008. The 100M commands are in its benchmark section; `mise run bench:clickhouse:partitions` runs the 10M partition comparison; at 100M, run `bench:clickhouse` with the same `--candidates` and `--modes` flags. Record the hardware and the spread of the warm runs, not only the median.

**Effort:** M
**Priority:** P3
**Depends on:** A machine that is not shared with other workloads.

## Ingest

### Define what a resent event with another anonymous id means

**What:** Decide what two events with the same id and different anonymous ids mean.

**Why:** Events that collapse under `FINAL` can still leave two different identity links behind.

**Context:** See `packages/clickhouse/sql/0003_identity_links_mv.sql`. Links are already separate per environment.

**Effort:** S
**Priority:** P3
**Depends on:** The batch ingest endpoint (#23).

### Rate limits and fair shares for ingest

**What:** Limit requests per client or project.

**Why:** A flood of made-up keys can fill the 10,000 places for key lookups, and one project's key can fill the room for batches. Both answer 503 to everyone else.

**Context:** See `apps/ingest/src/keys.ts` and `batch-route.ts`, and ADR-0013.

**Effort:** M
**Priority:** P2
**Depends on:** The batch ingest endpoint (#23).

### Ingest memory under large batches

**What:** Measure what a batch costs in memory, then lower the 200 MiB limit or reject earlier, and set the memory a replica needs.

**Why:** With 300 batches of 949 KiB at once, the process reached 1,074 MiB with ClickHouse healthy and 1,651 MiB with ClickHouse not answering. A replica with less memory can be killed before the limit refuses anything.

**Context:** `MAX_BYTES_IN_PROGRESS` in `apps/ingest/src/batch-route.ts` counts body bytes, not the parsed objects built from them. Measured on macOS with no memory limit on the process.

**Effort:** S
**Priority:** P2

### Create API keys without a repository checkout

**What:** A way to create, list and revoke keys using only the ingest image or a management API.

**Why:** The key tasks run through `mise`, so someone running only the container image cannot create a key.

**Context:** `apps/ingest/Dockerfile` ships the bundle only. A management API is the likelier long-term home.

**Effort:** S
**Priority:** P3
**Depends on:** The batch ingest endpoint (#23).
