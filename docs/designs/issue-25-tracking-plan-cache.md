# Cache tracking plans and invalidate on change

## ELI5

Ingest receives event batches and already checks API keys through a short-lived cache. Issue #25 gives it a matching cache for the tracking plan of each project. The cache keeps at most 10,000 project plans and a 64 MiB aggregate snapshot budget, and refreshes each plan within 60 seconds. A plan is the published event contract stored in Postgres, such as which event names and properties are allowed. Reading the cache is fast and does not query Postgres per batch or event. Once a cached plan reaches 60 seconds old, ingest no longer serves it while Postgres is unavailable. Cold misses and refresh failures return 503 instead of making an uncertain validation decision. This ticket does not implement reject, warn or quarantine behavior; issue #24 owns validation. The cache also has no notification dependency and does not add a new library.

## Before → after

- Before: ingest has no plan lookup; the tracked plan snapshots exist in Postgres, but batch checks cannot use them.
- After: ingest has a bounded project-plan cache, refreshes active plans within 60 seconds, and answers 503 when no usable plan can be loaded during a Postgres outage.

## Why it matters

Tracking-plan validation must not turn Postgres into a per-event dependency. A bounded cache keeps the hot path predictable and gives a published plan time to propagate without making the data store a point on every event.

## What caused this work

GitHub issue #25 requires a bounded in-memory cache, refresh or invalidation within a documented time, and tested behavior when Postgres is unavailable.

## Big decisions

1. **TTL refresh (recommended): 60-second maximum staleness.** It matches the existing API-key cache and requires no Postgres-trigger, listener, or queue infrastructure. A stale entry remains usable for at most the refresh window.
2. **Bounded project cache (recommended): 10,000 entries.** It prevents unbounded memory growth and evicts the oldest entry when full.
3. **TTL fail-closed (recommended).** The cache never serves an entry older than 60 seconds. Cold misses and refresh failures yield 503 with `Retry-After: 5`, consistent with ingest storage failures. Failed refreshes get a 5-second negative cooldown so concurrent or repeated requests do not repeatedly query Postgres.
4. **Cache one `PlanSnapshot | null` per project (recommended).** No plan means “no published plan,” not a cache lookup failure. A null plan can support the existing observed-registry behavior once issue #24 is wired.
5. **Keep project settings outside this ticket (recommended).** The Postgres schema currently stores tracking-plan snapshots but has no implemented `unplanned_mode` storage. Issue #24 or a later settings migration owns that field; this ticket caches only the snapshot that exists today.
6. **Bigger outcome (recommended off): push invalidations from publish operations.** It could shorten propagation below 60 seconds, but requires delivery guarantees and operational handling for lost notifications.

## Implementation plan

Open with the existing facts: Postgres already contains immutable plan snapshots in `tracking_plans` and `tracking_plan_versions`, and ADR-0002 defines one snapshot per project. The ingest service currently has a bounded TTL cache pattern for API keys but no plan lookup. The smallest complete implementation adds a plan store in `packages/db`, an ingest-side cache, and tests around the existing route/app wiring.

1. Add `findTrackingPlan(db, projectId)` in `packages/db/src/tracking-plans.ts`, exported from `packages/db/src/index.ts`. The query joins `tracking_plans.current_version` to `tracking_plan_versions(plan_id, version)`, reads only the snapshot JSON for one project, and returns it unvalidated as `Json | null`. The ingest plan store (step 2) validates it with `PlanSnapshot.safeParse`; malformed JSON or snapshots are a per-project lookup failure, never silently accepted event data or shared with another project.
2. Add `apps/ingest/src/plans.ts` with a `PlanStore` interface exposing `find(projectId): Promise<PlanSnapshot | null>`. Implement a TTL map with 60-second entries, at most 10,000 projects and at most 64 MiB of serialized snapshot data. Share concurrent refreshes for one project. Use a 5-second negative cooldown after a failed lookup so repeated requests get 503 without querying Postgres again. A snapshot that exceeds the byte budget or fails Zod validation is logged through a generic code, never logged with snapshot contents, and produces a project-level 503.
3. Wire the store into `buildApp()` with the existing `createDb()` instance and make it a `batchRoute()` dependency. Resolve the project plan once after key authorization and before `checkBatch()`; keep `plan_version = null` until issue #24 performs validation and assigns the validated snapshot version. The route must not perform a plan query per event or in a per-event loop.
4. Document the 60-second refresh interval, 64 MiB cache budget, 5-second refresh cooldown and Postgres outage policy in the source and in a short ADR or existing ingest ADR. Maximum staleness is measured from the successful lookup start, as with API-key cache entries.
5. Add unit tests in `apps/ingest/src/plans.test.ts` for found, no-plan, malformed, oversized, eviction, byte-budget eviction, TTL expiry, cold and warm lookup failures, concurrent lookup, negative cooldown, and recovery. Add a real-Postgres test that publishes a new snapshot and verifies the store refreshes to the new `version` within a TTL-controlled clock.
6. Add batch-route tests for plan lookup once per batch, no plan query per event, cold-cache Postgres failure producing 503 with `Retry-After: 5`, and no plan lookup for a batch whose body is invalid.

### Prior art & build-vs-reuse

Q1: What already exists:

- ADR-0002 defines the immutable plan snapshot and says ingest caches one snapshot and `unplanned_mode` per project.
- `tracking_plans` and `tracking_plan_versions` already exist in migration `0004-tracking-plans.ts`.
- `apps/ingest/src/keys.ts` already provides bounded TTL caching with strict expiry, concurrent lookup sharing, batched in-turn lookup, and clear outbound-outage handling.
- The approved batch-ingest design in the repository specifies 2-second Postgres deadlines and 503 behavior for store outages.

Q2: Candidate choices:

| Candidate                  | License               | Fit                                                                                       | Decision             |
| -------------------------- | --------------------- | ----------------------------------------------------------------------------------------- | -------------------- |
| Existing key-cache pattern | Repository Apache 2.0 | Reuses proven bounded-map and in-turn lookup behavior                                     | Reuse and adapt      |
| New cache dependency       | Various               | Adds dependency, lifecycle and license review without a required feature                  | Skip                 |
| Postgres LISTEN/NOTIFY     | Built-in Postgres     | Sub-second invalidation, but delivery and reconnect behavior add operational moving parts | Skip for this ticket |
| TTL refresh                | Plain code            | Small, predictable, matches existing key behavior                                         | Adopt                |
| Stale entry after TTL      | Plain code            | Could serve a plan that is no longer known to match Postgres                              | Skip                 |

Q3: The strongest evidence against TTL refresh is that publishing a plan can remain stale for up to 60 seconds. That is acceptable for this ticket because issue #25 explicitly allows documented time-based refresh, and issue #24's plan validation can define whether any tighter publish guarantee is needed.

Q4:

| Decision                  | Changed (yes/no) | Origin                   | Note                                                                                                   |
| ------------------------- | ---------------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| Refresh interval          | No               | brief/baseline           | Unchanged (justified): internal key-cache precedent supports 60 seconds                                |
| Cache bound               | No               | internal peer/code audit | Unchanged (justified): existing found-key cache uses 10,000 entries                                    |
| Outage policy             | No               | engineering judgment     | Unchanged (justified): strict TTL expiry and fail-closed misses prevent stale or uncertain enforcement |
| External cache dependency | No               | engineering judgment     | Unchanged (justified): no dependency is needed                                                         |
| Project settings scope    | Yes              | internal peer/code audit | Postgres has no implemented `unplanned_mode` field, so this ticket caches snapshots only               |

External decision shifts: 0.

Q5: Stopped after one invariant pass. Calls: 4 internal verification/substantive sources; searches: 0; failed fetches: 0. The pass changed no architectural fork. Invariance check: would another pass flip a disposition, license constraint or architectural fork? no, because the repository schema and existing cache implementation fully cover the implementation shape.

### Alternatives

- **Postgres query on every batch:** rejected. It puts the hot ingest path behind Postgres and directly violates the issue context.
- **Postgres query on every event:** rejected as worse; it can overwhelm the database and add latency to all events.
- **Push invalidation with LISTEN/NOTIFY:** rejected for this ticket. It can reduce staleness but introduces reconnect, delivery-loss, and duplicate-invalidations behavior that this ticket does not ask for.
- **Unbounded TTL cache:** rejected because one active project or malicious key can otherwise cause memory growth.
- **Cache indefinitely:** rejected because plan publishing would never refresh within a controlled time.

### Trade-offs

Plan changes may be delayed by up to 60 seconds. The cache holds plan snapshot memory for active projects, bounded by 10,000 entries and 64 MiB. During a database outage, a valid entry stops at 60 seconds and the service returns 503. Failed lookups are throttled for 5 seconds so a database outage does not turn every request into a Postgres attempt.

### What can't be undone

If the cache policy is wrong, ingest could temporarily enforce an old plan or reject work without a usable plan during Postgres recovery. That can cause batch responses of 503 or delayed application of a publish. It does not delete, rewrite or expose stored event data; reverting the code removes only the cache behavior.

### What's still uncertain

- The project settings table or column for `unplanned_mode` is not implemented. This plan does not silently invent its storage or behavior.
- Whether 60 seconds and 64 MiB are final operator-configurable settings is unresolved; this plan recommends constants shared with the existing service cache conventions.
- How issue #24 wires the store into `checkBatch()` will remain there unless the ticket owner chooses to combine #24 and #25.

## Review record

- F1: fixed: the plan now resolves the project plan once per batch while issue #24 owns enforcement and `plan_version` assignment.
- F2: fixed: entries expire strictly at 60 seconds and Postgres refresh failures return 503 instead of serving expired plans.
- F3: fixed: the cache now has both a 10,000-entry bound and a 64 MiB aggregate snapshot-byte budget with oversized-snapshot tests.
- F4: fixed: the database lookup is one project ID per call, with concurrent calls for that project sharing one pending lookup.
- F5: fixed: malformed JSON or `PlanSnapshot` data is isolated as a project-level lookup failure and cannot match or affect another project.
- F6: fixed: failed refreshes use a 5-second negative cooldown and the plan includes repeated-outage and recovery tests.
