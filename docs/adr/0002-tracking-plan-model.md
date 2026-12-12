# 0002. Tracking plan model and enforcement modes

Status: proposed · Date: 2026-12-12

## Context

Developers must be able to send events without registering them first. The tracking plan is therefore optional governance, not a prerequisite. The tracking plan UI shows per-event enforcement mode, version history and per-event violation counts.

## Decision

**Observed registry.** Ingest accepts any event name and auto-registers a new name as _unplanned_ (name, first seen, last seen, observed property names and inferred types). Unplanned events are stored with `plan_version = null` and never fail validation unless strict mode is on.

**Plan snapshot.** A plan is an immutable, numbered snapshot per project (`version`, `published_at`, `published_by`, `note`, `events`). Publishing writes a new version; nothing is edited in place. Old events keep the `plan_version` they were validated against and are never rewritten. Version history is the list of snapshots; per-event history in the UI is a diff between snapshots.

**Planned event** (`name`, `description?`, `mode`, `properties`). `mode` is `reject`, `warn` or `quarantine`:

- `reject`: the event is dropped and reported in the batch response.
- `warn`: the event is stored and the violation counted.
- `quarantine`: the event is stored in a holding table and kept out of reports until released or discarded.

**Property** (`name`, `type`, `required`, `description?`). Types: `string`, `number`, `integer`, `boolean`, `datetime`, `enum` (with `values`), `array` (of a scalar type), `object` (untyped). Properties not listed on a planned event are allowed and not violations.

**Project strict mode.** A project setting `unplanned_mode`: `allow` (default), `reject` or `quarantine`. It applies only to unplanned events.

**Violations.** Counted as a rollup keyed by `(project_id, day, event_name, plan_version, rule)` with a `count`. Rules: `unplanned_event`, `missing_required`, `wrong_type`, `invalid_enum`. The shape is defined in `packages/schema`; physical storage is decided with the event store design (proposal: a ClickHouse summing table fed in batches by ingest, so the hot path never updates Postgres rows).

**Manifest.** A versioned projection of one plan snapshot for build-time use: `manifest_version` (1), `plan_version`, and `events` with each event's `name`, `description` and `properties`. It omits `mode`, publisher and notes. SDK codegen reads it to emit typed helpers. An SDK `strict` option (off by default) checks `track()` calls against the manifest and throws on an unknown event or a property mismatch. This is a developer guard, not a security boundary; the server (strict mode and per-event modes) stays authoritative.

## Alternatives

- Plan as prerequisite (reject all unregistered events): rejected, breaks code-first instrumentation and loses events on typos or old app versions.
- Per-event versions: rejected, the manifest and ingest cache become assembled from many rows.
- Draft rows that publish into snapshots: deferred; the UI can add drafts without changing this contract.
- Violation counts derived by scanning events: rejected, too slow for the UI.

## Consequences

- The charter line "the tracking plan is the contract" becomes opt-in: it holds for planned events, and for unplanned ones when strict mode is on.
- Ingest caches one snapshot and the `unplanned_mode` per project.
- Quarantine needs a holding table and a release path in the event store and the UI.

## Open questions

- Unlisted properties on planned events: allowed (proposed) or optionally rejected per event?
- Violation storage: ClickHouse summing table (proposed) or Postgres counters?
- Should `reject` in a batch fail the whole request or only that event? Proposal: per-event, with a partial-success response.
- Retention of quarantined events before auto-discard.
