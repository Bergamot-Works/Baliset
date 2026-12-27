# Validate events against the tracking plan

## ELI5

A project can publish rules for events like checkout. Today ingest fetches those rules and ignores them. With this change, each event gets checked against the same plan for the whole batch. A bad checkout can be dropped, counted and kept, or held privately for 30 days. Good events beside it still go through. Events without a rule stay welcome by default. The response tells the sender which positions were dropped or held.

## Before → after

Today even a planned checkout missing its required price reaches reports with no version. Under plan 7, reject drops it, warn stores it with version 7, and quarantine holds it with version 7 outside reports and identity links. A valid checkout always reaches reports with version 7.

## Why it matters

A single broken client can skew a funnel. Teams need to see how often a rule fails and choose when to start dropping data without blocking unrelated events.

## What caused this work

[Issue #24](https://github.com/Bergamot-Works/Baliset/issues/24) asks for shared validation, enforcement, accurate versions and visible per-event failures. The cache from #25 supplies a snapshot. ADR-0002 defines the policy and ADR-0013 defines the existing batch contract.

## Big decisions

1. **Keep v1 and count held events as accepted for storage.** Add optional ordered quarantined indexes so senders know what stayed out of reports. Keep warnings in violation counts. This preserves accepted plus rejected equalling batch size. Strict response parsers may need an update.
2. **Count each broken rule once per event per attempt, on the UTC receipt day.** Several missing fields count once. Retries can inflate counts. Allowed unknown names register without a violation. Strict unknowns count as unplanned_event.
3. **Enforce project settings even without a published plan.** Default to allow. A strict project with no plan will drop or hold every otherwise valid event. Register observed names and property types only for allowed unplanned events, so discarded and held data stay out of discovery.
4. **Ship holding storage and expiry here.** Release, manual discard and management screens require separate permissions and workflows. Until those ship, held events can expire without an operator recovery path.
5. Bigger outcome (recommended off): preview a proposed plan against historical traffic before publishing. That requires a report specification, access checks and a UI for comparing versions.

## Implementation plan

The batch route checks that a snapshot loads but throws away the result. Pass the cached policy to the shared validator and split the batch by destination. Add project settings and batched ClickHouse writes for held events, violations and observed metadata. Remove the unconditional null version and update the obsolete cache and single-write text in ADR-0013.

1. In packages/db add a migration for projects.unplanned_mode with a check constraint and default allow. Regenerate types. In src/tracking-plans.ts start from the project and left join its current snapshot in one query. Distinguish no publication from a missing project or broken pointer. In apps/ingest/src/plans.ts parse ProjectSettings and PlanSnapshot together, preserving cache budgets, expiry, cooldown and concurrent lookup sharing. Bad data or lookup failures return 503 before writes.
2. Export a pure matcher from packages/schema/src alongside plan.ts. Index event names, property definitions and enum values once per cached plan. Count required keys matched while walking supplied own properties, avoiding a scan of every declared field per event. Compare literal names including dots. Ignore extras and absent optional fields. Missing required keys give missing_required. Present null, wrong primitives, non-string enums and invalid array items give wrong_type. Unknown enum strings give invalid_enum. Use finite numbers, integral numbers for integer, Zod ISO UTC datetime, non-null non-array objects and homogeneous scalar arrays including empty arrays. Never coerce.
3. In apps/ingest/src/batch-route.ts and check-batch.ts preserve envelope, safety and time checks first. Only inspect event properties. Use one cached policy per batch. Any matched name gets the snapshot version, even on violation. Unmatched names get null (0 in ClickHouse). Route by mode only on violations. Retain original indexes for both writers. For reject return the first rule in ViolationRule schema order as code with field properties or event_name. Never echo names, values or plan details. Count all distinct rules regardless of mode.
4. Add successive packages/clickhouse/sql migrations, register readiness checks and update drift tests. Hold full serialized StoredEvent plus rule codes in a separate ReplacingMergeTree with the event dedupe dimensions, receipt time and version. No link view. Use receipt-based 30-day TTL and require future reads to exclude expired rows immediately since physical deletion waits for merges. Preserve nulls and empty objects in the serialized payload. Use SummingMergeTree(count) keyed exactly as ViolationRollup and read with grouped sum(count). For discovery batch project, name, first/last receipt and top-level key/type observations without values into an AggregatingMergeTree with min/max and latest non-null type by receipt time. Keep names even for empty bags. Infer concrete scalar types, ISO datetime before string, integer before number, array or object. Never infer enum. Project the result to ObservedEvent.
5. Extend packages/clickhouse/src/event-writer.ts behind its package boundary. Write nonempty normal and held groups with awaited async inserts and existing code 117 isolation, then batched metadata, excluding refused rows from discovery. Share one six-second deadline. Map refusals from either group to unstorable_event, sort all rejections, and exclude refused rows from accepted and quarantined. A reject-only batch still writes its counts. Any unsettled write gives 503 with Retry-After 5 and sanitized logs. Release the byte reservation in finally. No cross-table atomicity. A retry uses the current policy and can reach a different destination after a plan change.
6. Document choices in ADR-0013 with a runnable request and fixture. With the test project seeded, one POST with valid, rejected, warned and held rows at indexes 0–3 should return accepted 3, rejected index 1 with its rule and quarantined [3]. Explain how to correct each rule, drop a completed batch, and retry unchanged on 503. Apply migrations before rollout and drain old replicas before enabling enforcement.

### Tests

- Vitest table tests for every type, required versus null, extras, inherited and dotted keys, multiple rules, each mode, valid matches and unknown names with and without a snapshot.
- Real Postgres tests for existing projects, invalid modes, project isolation, publication and settings refresh within 60 seconds. Test cold failures and one lookup for 500 events.
- Mixed batch, all rejected, all held, envelope errors, both writer refusal mappings, privacy, timeouts and partial writes. Assert exact response indexes, counts and no leaked payloads.
- Real ClickHouse end-to-end checks for report and identity isolation, versions including 0, grouped counts before merges, observed metadata, expiry and unchanged retries. Test missing migrations and tables close readiness. Run mise run check and the database-backed suites with both stores available.

### Prior art & build-vs-reuse

**Q1.** ADRs 0002, 0008 and 0013, the cache design, schema, route, database migrations and writer already define the boundaries. The issue list separates writer throughput, idempotency and management UI. ClickHouse supplies the required engines and expiry.

**Q2.** Reuse Baliset's Apache-2.0 schemas, cache and writer. Adapt their types and tests in tree. Build the small deterministic matcher and destination split. Reuse the deployed ClickHouse engines with no new dependency, service or transfer of payloads. Skip a second schema engine because maintaining two rule definitions invites divergence.

**Q3.** The strongest objection is partial success across tables. A single insert was easier to retry, but cannot directly store independent reject counts and isolated payloads under the existing contracts.

**Q4.**

| Decision             | Changed (yes/no) | Origin                   | Note                                                  |
| -------------------- | ---------------- | ------------------------ | ----------------------------------------------------- |
| Project-first lookup | yes              | internal peer/code audit | The current inner join loses settings without a plan. |
| Expiry read filter   | yes              | external primary source  | TTL deletion waits for merges.                        |
| Summing table        | no               | brief/baseline           | Unchanged (justified): ADR-0002 specifies the engine. |

External decision shifts: 1

| Candidate                                                                                                         | Kind        | Claim Status  | URL                                                                                           | HTTP | Cited As Spec | API Fields |
| ----------------------------------------------------------------------------------------------------------------- | ----------- | ------------- | --------------------------------------------------------------------------------------------- | ---- | ------------- | ---------- |
| [ClickHouse TTL](https://clickhouse.com/docs/concepts/features/operations/delete/ttl)                             | spec_or_doc | verified_live | https://clickhouse.com/docs/concepts/features/operations/delete/ttl                           | 200  | yes           | n/a        |
| [SummingMergeTree](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/summingmergetree) | spec_or_doc | verified_live | https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/summingmergetree | 200  | yes           | n/a        |

**Q5.** One pass, 11 calls (1 search, 2 verification, 8 substantive, 0 failed). DB lookup and TTL changed the design. Other checks confirmed scope and constraints. GBrain was unavailable before research, so project context comes from GitHub and the checkout.

Invariance check: would another pass flip a disposition, license constraint or architectural fork? no, because accepted ADRs choose the storage and policy and the remaining choices are product semantics.

### Alternatives

A whole-batch error would strand valid events. Reporting held events as rejected would tell senders the payload was dropped. Per-event Postgres reads bypass the existing cache. A durable queue adds another service and still needs retry semantics.

### Trade-offs

A batch can need four writes within the same deadline. A 503 can follow a successful write. Resending can increase violation counts or put a previously held event into reports if the plan changed. A cached policy can lag publication by 60 seconds.

### What can't be undone

Dropped events and expired holds cannot be recovered from ingest. A wrong warn policy can put data into reports and identity links. Reverting code leaves those rows and any inflated counts in place.

### What's still uncertain

The ADRs leave response accounting, rule counting and discovery of strict unknowns open. Approval adopts decisions 1–4 above, including the lack of manual release in this change. Existing third-party parsers that reject extra response fields would need updating.

## Review record
