# 0003. Tenancy and identity model

Status: accepted; the Tenancy section is superseded by 0006; Amended by 0008 (Identity section) · Date: 2026-12-12

## Context

ADR-0001 fixes the envelope fields (`project_id` from the API key, `distinct_id`, `anonymous_id`, `groups`) and defers merge semantics here. ADR-0002 makes the tracking plan per project. Tenancy and identity are hard to retrofit, so both are decided before ingest ships.

A Baliset instance is run by one company. A hosted multi-tenant offering is not a current requirement, but nothing here should block adding one.

## Decision

### Tenancy

_Superseded by ADR-0006, which adds an Organization layer above Project. The Project and Environment semantics below still apply._

The hierarchy is **Instance > Project > Environment**. There is no Organization entity in v1.

- **Project** is the unit of isolation: events, tracking plan (ADR-0002), identity data and group data are all scoped by `project_id`. Storage keys stay `(project_id, ...)`.
- **Environment** (for example `production`, `staging`, `development`) belongs to a project. Each API key belongs to exactly one project and one environment. Ingest derives both from the key and stamps `environment` on `StoredEvent`, next to `project_id`. `EventInput` is unchanged, so a client cannot choose or spoof its environment. Reports filter by environment and default to production. The tracking plan is shared across a project's environments.
- An Organization layer can be added above Project later without touching event storage, because events are keyed by `project_id`.

The envelope change is additive: `StoredEvent` gains `environment` (a non-empty string of 1–200 characters, set from the API key). ADR-0001 is amended accordingly.

### Identity

Events are immutable and identity is resolved at query time.

- **Linking.** An event that carries both `anonymous_id` and `distinct_id` links the two. A ClickHouse materialised view derives the mapping `(project_id, environment, anonymous_id) -> distinct_id` from events, so a link applies only within its environment (ADR-0008). There is no separate identify call and ingest stays stateless. An event with only one of the two ids creates no link. A link needs both ids present and different: an event whose `anonymous_id` equals its `distinct_id` (a self-link) creates no link.
- **First link wins.** An `anonymous_id` stays attached to the first `distinct_id` it was linked to, by event timestamp. Equal timestamps go to the smaller `distinct_id`. A later link to a different `distinct_id` is ignored for resolution and counted, so a shared device cannot chain two people into one.
- **Late links.** A link that arrives late with an earlier timestamp takes over as the first link. The result does not depend on arrival order, so a replay or backfill gives the same answer, and a report that already resolved that `anonymous_id` can change after a late upload.
- **Conflicts.** Conflicts are reported as the number of other `distinct_id`s linked to the same `anonymous_id` only. The link table stores no event counters, so resent events and re-inserted events cannot affect it.
- **Resolution.** A resolved user is `coalesce(mapping[anonymous_id], distinct_id)`. Reports that count users join through the mapping; events are never rewritten, so a link made today also resolves older anonymous events.
- **Unmerge.** An operator can unmerge a link. This writes a timestamped row to an override table that suppresses the mapping; it neither deletes the mapping nor rewrites events. Unmerge is available only through the authenticated management API.
- **SDK contract.** On logout or reset the SDK rotates `anonymous_id`. Without this, the next person on a shared device would keep the first user's link.

### Groups

Account-level analytics use the existing `groups` field: a group type and a group id per event. Group properties live in a separate per-project table. The input path for group properties is not defined by the envelope today and needs its own decision before group traits can be written. Groups have no merge semantics in v1.

### Threat note

The API write key is public, and links are asserted by the client. A client can send events that link its own `anonymous_id` to someone else's `distinct_id` and pollute that profile. First-link-wins limits this to anonymous ids the attacker controls. Because event time decides, a client can also backdate a link to become the first link; this too is limited to anonymous ids the attacker controls. A server-side (secret-key) identify path that is trusted over client links is a deferred option.

### Erasure

Erasing a user deletes their events and their mapping rows, including the rows of every `anonymous_id` linked to them, and writes an audit record. Export reads the same set. Both operate on the resolved user, so they cover pre-login events.

## Alternatives

- **Project-only tenancy, environments as separate projects:** rejected. The tracking plan is per project, so each environment would duplicate it, and comparing production with staging would be cross-project work.
- **Organization entity now:** rejected. One company runs one instance, so the layer would carry no isolation requirement. It can be added above Project without changing event keys.
- **Environment sent by the SDK:** rejected. A client could mislabel or spoof it, and it would change the accepted `EventInput`.
- **Write-time resolution (stamp a resolved id at ingest):** rejected. Retroactive merges would rewrite stored events, and ingest would become stateful.
- **Explicit identify events:** rejected for v1. Every event already carries both ids, and a second link path would give two ways to do one task.
- **Client-asserted ids only, no merges:** rejected. Funnels and conversion across login would break.
- **Materialised person and group profiles:** rejected. It adds write-time state with no current need.

## Consequences

- Every user-level query joins through the mapping. The cost is unmeasured and is part of the event table benchmark; so is whether `environment` belongs in the events sort key. Both are measured in ADR-0008, which keeps `environment` in the key.
- API keys carry a project and an environment. Ingest resolves both from the key.
- ~~The system-data schema has no organizations table.~~ Superseded by ADR-0006: projects belong to an organization.
- ADR-0001 gains an additive `StoredEvent.environment`; `packages/schema` must follow.
- The management API and UI need an unmerge action, a per-user export and an erase action, with an audit trail.
- SDKs must implement the reset behaviour on logout.

## Open questions

- Which actor may unmerge, and what the audit record holds.
- Whether group properties are last-write-wins or versioned, and how they are written.
- How erasure interacts with ClickHouse deletion latency and retention.
- Whether a secret-key identify path is needed in v1.
