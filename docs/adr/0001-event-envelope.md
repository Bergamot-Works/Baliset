# 0001. Event envelope

Status: accepted · Date: 2026-12-12

## Context

The envelope is the contract between SDKs, ingest, storage and the UI. Identity semantics (merges, anonymous to known) belong to ADR-0003; this ADR only fixes the fields. Events need no pre-registration (ADR-0002), so the envelope must be valid for any event name.

## Decision

Two shapes, both in `packages/schema` as Zod schemas with exported JSON Schema.

**`EventInput`** (what an SDK sends in a batch):

| Field             | Type                                       | Notes                                                                                                                                                                            |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event_id`        | UUIDv7 string                              | Client-generated. Idempotency and dedupe key with `project_id`                                                                                                                   |
| `event_name`      | string, 1–200 chars                        | No pre-registration needed                                                                                                                                                       |
| `timestamp`       | RFC 3339 UTC string                        | Client clock, millisecond precision                                                                                                                                              |
| `distinct_id`     | string, 1–200 chars                        | Opaque to the envelope; resolution is ADR-0003                                                                                                                                   |
| `anonymous_id`    | string, 1–200 chars, optional              |                                                                                                                                                                                  |
| `session_id`      | string, 1–200 chars, optional              |                                                                                                                                                                                  |
| `properties`      | object of JSON values                      | Typed per tracking plan when the event is planned                                                                                                                                |
| `user_properties` | object of JSON values, optional            |                                                                                                                                                                                  |
| `groups`          | record of group type to group id, optional | Account-level ids                                                                                                                                                                |
| `context`         | object                                     | `sdk {name, version}`, `platform` (`web`, `ios`, `android`, `server`, `other`), `app_version`, `os {name, version}`, `locale` (BCP 47); all optional except `sdk` and `platform` |

`project_id` is **not** in the input. Ingest derives it from the project API key so a client cannot write into another project.

**`StoredEvent`** is `EventInput` plus fields ingest sets:

| Field          | Type                       | Notes                                                                                            |
| -------------- | -------------------------- | ------------------------------------------------------------------------------------------------ |
| `project_id`   | UUID                       | From the API key                                                                                 |
| `environment`  | string, 1–200 characters   | From the API key (ADR-0003)                                                                      |
| `received_at`  | RFC 3339 UTC string        | Server clock                                                                                     |
| `plan_version` | positive integer or `null` | Plan version the event was validated against; `null` when the event name is unplanned (ADR-0002) |

Timestamps (`timestamp`, `received_at`) must have exactly millisecond precision (`2026-12-12T10:00:00.123Z`). A `__proto__` key anywhere in `properties`, `user_properties` or `groups` is rejected rather than silently dropped. A `constructor` key whose value is an object with a `prototype` key is rejected in the same places, because common JSON body parsers refuse it as prototype poisoning; a `constructor` key with any other value is allowed (amended 2026-12-22). Text fields (`app_version`, `sdk` and `os` names and versions, group types and ids) are 1–200 characters; `locale` must have a BCP 47 shape (a 2–3 letter language plus up to four subtags, for example `pt-BR`). The 100-key limit applies to the top level of each bag and is checked before the bag is parsed; nested breadth is bounded only by the event size limit.

Limits (enforced by ingest): `properties`, `user_properties` and `groups` at most 100 keys each, nested depth at most 5, one event at most 32 KiB serialized. IP address and user agent are not envelope fields; their handling is a separate privacy decision, not made here.

## Alternatives

- `project_id` in the body: rejected, spoofable and redundant with the key.
- Server-assigned `event_id`: rejected, breaks idempotent retries from offline queues.
- Flat context fields: rejected, grouping keeps the top level stable as context grows.

## Consequences

- Retries from mobile offline queues are safe: same `event_id`, same row. ADR-0008 makes this precise: a retry collapses at merge time when it resends the same `event_id`, `event_name`, `distinct_id` and timestamp date.
- Adding a context field is backwards compatible; changing a required field is a breaking change needing a new ADR.
- Event storage keys dedupe on `(project_id, event_id)`. Amended by ADR-0008: the events table dedupes on its full sort key, which ends in `event_id`.

## Resolved questions

- Clock skew: keep client `timestamp` and server `received_at`; clamp nothing. Reports choose which to use.
- Limits: the limits above ship as defaults and may become configurable later.
- Batch envelope (a `sent_at` for skew correction) is left to the ingest endpoint design.
