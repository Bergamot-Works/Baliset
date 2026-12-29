# 0013. Batch ingest contract

Status: accepted · Date: 2026-12-22

## Context

SDKs need one way to send events to the ingest service (ADR-0012), and have to know from the answer whether to drop a batch, change it or send it again. ADR-0001 fixes the event envelope and leaves the batch envelope to the endpoint design. ADR-0003 and ADR-0006 put a project and an environment on every API key. ADR-0008 fixes what a retry has to keep identical for its events to dedupe, and requires ingest to cope with skewed timestamps and with batches that would span more than 100 monthly partitions.

## Decision

### Request

`POST /events` with `Content-Type: application/vnd.baliset.v1+json` and `Authorization: Bearer <key>`.

```json
{
  "events": [
    {
      "event_id": "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
      "event_name": "checkout_started",
      "timestamp": "2026-12-22T10:00:00.000Z",
      "distinct_id": "user_1",
      "properties": {},
      "context": {
        "sdk": { "name": "curl", "version": "0" },
        "platform": "server"
      }
    }
  ]
}
```

The body is a strict object, `events` alone, with 1 to 500 events and at most 1 MiB (1,048,576 bytes). It has to be valid UTF-8; a leading byte order mark is skipped. Compressed bodies are not accepted (`Content-Encoding` must be absent or `identity`). Events are checked one by one, so a bad event does not reject the others.

`POST` is the only method. Every other one gets 405 with `Allow: POST`, without a key, except `OPTIONS`, which is answered for CORS with 204. `CONNECT` and methods unknown to the HTTP parser never reach the route.

A `POST` is checked in this order: the readiness gate (below), the key, the content encoding and a missing content type, the media type and body size, the JSON, the `Accept` header, the wrapper, the event count, room for the batch (see Storage), the key again, the gate again, the plan lookup (see Tracking-plan cache). The gate and the key are first checked before the body is read.

### Tracking-plan cache

Ingest resolves a project's current published plan once per batch, after the API key
is authenticated and before the event batch is checked. Only a cold or expired cache
entry queries Postgres, and never once per event.

The plan cache keeps at most 10,000 projects and 64 MiB of serialized settings and snapshots.
A successful entry expires after 60 seconds, counted from the start of its lookup,
so a newly published plan applies within 60 seconds. A cold miss or expired entry
requires a successful Postgres lookup; ingest does not serve an expired plan during
a Postgres outage. Failed lookups are cooled down for 5 seconds per project to avoid
repeated database attempts. Concurrent requests for the same project share one
lookup.

Postgres supplies the project setting and optional snapshot together.
Missing projects, broken publication pointers, malformed data and oversized
entries give 503 before writes, with `Retry-After: 5` and no policy contents
in the logs or response. The cache compiles each policy once.

After envelope, safety and time checks, match names and top-level `properties`
keys literally. Ignore extra properties and absent optional keys. Stamp matches
with the snapshot version even on violations. Valid events always reach reports.
On violation, `warn` keeps the event in reports, `reject` discards it and
`quarantine` holds it separately. Unmatched names have a null version (0 in
ClickHouse). Even without a publication, project `unplanned_mode` applies.
The default `allow` records observations without a violation. Strict settings
reject or hold every unknown name.

Count each distinct broken rule once per event per attempt, including warnings.
Group by project, UTC receipt day, name, version and rule, using `sum(count)`
even before parts merge. For a rejection return only the first applicable rule
in the following order. The field is `event_name` for the first and `properties`
for the others.

- `unplanned_event` — use a published event name or publish its definition.
- `missing_required` — supply all required keys.
- `wrong_type` — use the declared type without coercion. Omit optional keys
  instead of sending null. Use UTC ISO datetimes and arrays of the declared scalar type.
- `invalid_enum` — send an exact allowed string.

### Versioning

The path names the resource and carries no version. The version of the contract is part of the media type, which describes the message: `application/vnd.baliset.v1+json`, for the request and for the 200 answer. Parameters and letter case are ignored. Errors are `application/problem+json` and are the same in every version.

- The version is a whole number and changes only for a change that would break an existing client. The server then takes the old and the new media type side by side.
- There is no default. Plain `application/json`, or a version the server does not know, gets 415 with `Accept-Post` naming what it takes.
- An `Accept` header that does not allow the v1 media type gets 406 and nothing is stored. No `Accept`, `*/*` and `application/*` allow it. Errors are problem details whatever `Accept` says.
- Ingest is self-hosted, so an SDK can be newer than its server. The request wrapper and the event envelope refuse unknown fields, so a new request field needs a new version, and an SDK that gets 415 can fall back to an older one.

### Response

```json
{
  "accepted": 2,
  "rejected": [{ "index": 1, "code": "invalid_event", "field": "timestamp" }]
}
```

Version 1 counts held events in `accepted`. The optional `quarantined` array
lists their zero-based indexes in ascending order and is omitted when empty.
Strict response parsers should accept this field and the additional rejection
codes before enforcement is enabled. Accepted plus rejected equals batch size.

`rejected` is ordered by `index`, the position of the event in the request. `field` is optional and only ever a top-level envelope field of our schema. Client keys and values are never echoed.

An error is a problem details object (RFC 9457): `{ "title": "<status text>", "status": <status>, "code": "<code>" }`. There is no `type`, which makes it `about:blank`; `code` is our extension, and what clients act on. This holds for every route of the service. `GET /ready` answers a state, not an error, also with a 503.

| Status         | `code`                            | When                                                    | SDK action                                                          |
| -------------- | --------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| 200            |                                   | Body readable; `accepted` events are stored             | Drop the whole batch. Never resend rejected events                  |
| 400            | `invalid_json`                    | Not JSON, or not valid UTF-8                            | Do not retry unchanged                                              |
| 400            | `invalid_body`                    | Wrong wrapper shape, zero events, or an unreadable body | Do not retry unchanged                                              |
| 401            | `invalid_key`                     | Key missing, malformed, unknown or revoked              | Stop and report                                                     |
| 405            | `method_not_allowed`              | Not `POST`                                              | Do not retry                                                        |
| 406            | `not_acceptable`                  | `Accept` does not allow the v1 answer                   | Do not retry unchanged                                              |
| 413            | `body_too_large`                  | Over 1 MiB                                              | Split and resend; drop and report an event that gets 413 on its own |
| 413            | `too_many_events`                 | Over 500 events                                         | Split and resend                                                    |
| 415            | `unsupported_media_type`          | Unknown media type or version, none, or compressed      | Do not retry unchanged                                              |
| 503            | `unavailable`, with `Retry-After` | Stores not ready or failing, or too many batches        | Resend the same batch with backoff                                  |
| 408, other 5xx | none                              | Write outcome unknown; a 500 (a bug) carries no `code`  | Resend the same batch with backoff                                  |
| no response    |                                   | Write outcome unknown                                   | Resend the same batch with backoff                                  |

- Every 401 has the same body and carries `WWW-Authenticate: Bearer`. The scheme name is accepted in any letter case.
- `Retry-After` is 5 seconds.
- A request has 30 seconds to arrive, then gets 408. Requests that the HTTP parser refuses (408, 431 and some 400s) are answered without a `code`.
- While the service is shutting down, a request that arrives on a connection still open can get a 503 from the HTTP framework itself. It is not a problem details object and carries no `code`, no CORS headers and no `Retry-After`. It is resent like any other 503.

### Rejected events

| `code`                   | Meaning                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `invalid_event`          | Does not match the envelope (ADR-0001), or one of the two cases below              |
| `event_too_large`        | Over 32 KiB serialized                                                             |
| `timestamp_out_of_range` | Outside the time window                                                            |
| `unsafe_number`          | A number beyond ±(2^53−1) anywhere in `properties`, `user_properties` or `context` |
| `unstorable_event`       | ClickHouse refused the event although it passed the other checks                   |

- `invalid_event` also covers a key in `properties` or `user_properties` that contains `%2E` in any letter case, which could not be told apart from an escaped dot, and a key or string anywhere in an event with an unpaired UTF-16 surrogate.
- `unsafe_number` includes numbers written like `1e300` or `1e400`. The JSON parser has already rounded such numbers, and ClickHouse refuses a whole insert for integers outside 64 bits. SDKs send large ids as strings.
- A `__proto__` or `constructor.prototype` key rejects only its event. The batch route parses JSON without the framework's prototype-poisoning guard, which would refuse the whole body, and the schema refuses these keys. Other routes keep the guard. A raw body is never merged into another object.

### Enforcement example

Use fresh, migrated disposable stores with a single organization. Run
`mise run keys:create -- --project shop --environment production` and set
`KEY` to the printed key. Before starting ingest, publish this test fixture
with `psql "$DATABASE_URL"`.

```sql
BEGIN;
INSERT INTO tracking_plans (organization_id, project_id)
SELECT organization_id, id FROM projects WHERE slug = 'shop'
RETURNING id AS plan_id, organization_id \gset

INSERT INTO tracking_plan_versions (organization_id, plan_id, version, snapshot)
VALUES (:'organization_id', :'plan_id', 1, '{
  "version":1,"published_at":"2026-06-15T12:00:00Z","published_by":"owner",
  "events":[
    {"name":"purchase","mode":"reject","properties":[{"name":"amount","type":"integer","required":true}]},
    {"name":"preview","mode":"warn","properties":[{"name":"amount","type":"integer","required":true}]},
    {"name":"refund","mode":"quarantine","properties":[{"name":"amount","type":"integer","required":true}]}
  ]
}');
UPDATE tracking_plans SET current_version = 1 WHERE id = :'plan_id';
COMMIT;
```

Run `mise run dev:ingest`. In another shell with the key, send one batch.

```sh
node --input-type=module <<'JS' | curl -sS http://127.0.0.1:3001/events \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/vnd.baliset.v1+json" --data-binary @-
import { randomUUIDv7 } from "node:crypto"

const events = ["purchase", "purchase", "preview", "refund"].map((event_name, i) => ({
  event_id: randomUUIDv7(),
  timestamp: new Date().toISOString(),
  distinct_id: "shopper",
  event_name,
  properties: i === 0 ? { amount: 5 } : {},
  context: { sdk: { name: "curl", version: "0" }, platform: "server" }
}))
console.log(JSON.stringify({ events }))
JS
```

```json
{
  "accepted": 3,
  "rejected": [
    { "index": 1, "code": "missing_required", "field": "properties" }
  ],
  "quarantined": [3]
}
```

Index 2 reaches reports with a warning. Drop the entire batch on 200.
Supply an integer amount on future sends. On 503 wait five seconds and
resend the original body unchanged, preserving IDs and timestamps.

### What accepted means

The event is written to ClickHouse before the answer. Held events retain the
serialized stored envelope (including nulls and empty objects) and rule codes.
They feed neither reports nor identity links. Read with `FINAL` and
`received_at > now64(3) - INTERVAL 30 DAY` since TTL deletion waits for merges.
Held events can expire without recovery. Release and manual discard are separate work.

For normal events, JSON values in `properties`, `user_properties` and `context` are stored as the JSON parser reads them: numbers are 64-bit floating point, so long decimals are rounded and tiny ones such as `1e-400` become 0. Keys whose value is `null` or an empty object are dropped by the ClickHouse `JSON` type; array elements and empty arrays are kept. Strings and booleans are not converted to dates or numbers. This was checked against ClickHouse 25.8.

Writes across tables are not atomic. After a 503 some writes may have succeeded.
Retries use the current cached policy and can change destination after a policy
change. With the same project and environment, unchanged events dedupe within
each destination under ADR-0008. Attempt counts can increase on retry.

### Time window

`timestamp` must be from 365 days before to 24 hours after the time the server received the batch, both ends included. Nothing is clamped. The window spans at most 14 monthly partitions, far below ClickHouse's limit of 100 per insert (ADR-0008). An event near the older edge can be rejected on a late retry although the first attempt stored it; nothing is lost.

There is no `sent_at` to correct a skewed client clock. The correction would differ on each attempt and could move a retry to another date, which breaks dedupe.

### CORS

For `/events`: any origin, method `POST`, request headers `Accept`, `Authorization` and `Content-Type`, no credentials, `Retry-After` and `Accept-Post` exposed. A preflight needs no key and is answered even before the stores are ready. The key, not the origin, decides who may write, and no cookie is involved, so restricting origins would protect nothing. Errors answered by `POST /events` carry the CORS headers; 404s, HTTP parser errors, request timeouts and the shutdown 503 do not, so a browser sees them as no response.

`navigator.sendBeacon` cannot be used, as it cannot set `Authorization`. A web SDK uses `fetch` with `keepalive`, whose body browsers cap at 64 KiB, so it must send smaller batches when a page closes.

### Keys

- A key is `bls_` followed by 32 random bytes in base64url. `api_keys.key_hash` holds its SHA-256 in hex and `key_prefix` its first 12 characters. A fast hash is enough for a 256-bit random secret.
- Ingest looks up only keys of that format. It remembers a found key for 60 seconds (at most 10,000 keys), and checks the key again once the body has arrived, so a revocation applies to batches whose body arrives 60 seconds later, and an unknown or revoked key for 10 seconds (at most 1,000), so that junk does not query Postgres each time. The two caches are separate, are keyed by the hash, and are per process. Requests for the same uncached key share one lookup. A process runs one key query at a time, and the keys that arrive during it go into the next, so that a flood of unknown keys cannot fill the connection pool. At most 10,000 keys wait; more get 503, also for a real key that is not remembered. A lookup can wait for the query under way before its own, so it can take twice its deadline.
- While Postgres is down, remembered keys keep their answer (200 or 401). Other well-formed keys get 503, never 401.
- `mise run keys:create`, `keys:list` and `keys:revoke` take `--org <slug>`. With one organization it is used; with several it is required. `create` makes the organization `default` only when there is none, creates the project and environment if they are missing, and prints the key once, after the transaction has committed. `list` and `revoke` act only within the organization. Creating and revoking each write an `audit_log` row with `actor_type = 'system'` in the same transaction.

### Storage

- One awaited insert per nonempty group (`async_insert = 1`, `wait_for_async_insert = 1`). Write normal and held events first, then violation counts (even on reject-only batches) and discovery metadata.
- Discovery records only successfully stored unplanned names, first and last receipt, and latest non-null top-level property types without values. Equal millisecond timestamps use the lexicographically greatest type. Empty bags still register the name.
- Apply both stores’ migrations and drain older ingest replicas before enabling enforcement.
- Every insert sets `json_type_escape_dots_in_keys = 1`, so `a.b` and `a: { b }` stay distinct, and sets `input_format_try_infer_dates`, `input_format_try_infer_datetimes`, `input_format_json_read_bools_as_numbers` and `input_format_json_read_bools_as_strings` to 0. A dotted key is stored as the path `a%2Eb`; queries address it that way, and reading the JSON back needs the first setting too.
- ClickHouse does the batching: ingest has no buffer or flush timer of its own, so an answered batch is never only in its memory. An operator sets the flush interval and size as ClickHouse settings in `CLICKHOUSE_URL`; the writer's own settings, including the wait, take precedence.
- A process checks and writes at most 32 MiB of request bodies at once and answers 503 to more, which bounds what waits in memory behind a slow ClickHouse. This limit counts request bytes. Heap use also depends on the parsed objects and insert buffers. Discovery streams property rows with backpressure so the writer never assembles the entire expanded insert in memory. A batch counts as its body, and as 16 KiB at least, from when the body has arrived and been read, so that slow uploads cannot use up the room, until it is answered.
- At most 100 requests are open to ClickHouse at once (`max_open_connections` in `CLICKHOUSE_URL` overrides it); further inserts wait, within their deadline.
- Safety net: the checks above should keep out every value ClickHouse refuses, and this covers what they miss. On error code 117 the writer repeats the insert synchronously and parsed serially (`async_insert = 0`, `input_format_parallel_parsing = 0`), which names the refused row. It inserts that row on its own and rejects it as `unstorable_event` only if ClickHouse refuses it alone, then repeats with the rest. If no row is named, the named row is stored on its own, or time runs out, the answer is 503. Every other error is answered 503. Logs hold the error code and, for a refused event, its position in the batch.

### Deadlines and readiness

| Call                                        | Deadline        | On expiry                                        |
| ------------------------------------------- | --------------- | ------------------------------------------------ |
| Postgres connection, and key or plan lookup | 2 seconds each  | 503, nothing written                             |
| All ClickHouse writes and the safety net    | 6 seconds total | 503, possible partial writes and repeated counts |
| `GET /ready`, per store                     | 2 seconds       | 503                                              |

`GET /ready` answers 200 only if Postgres and ClickHouse answer and every migration of the running build is applied to both. In ClickHouse the tables and views have to exist too, each of its kind, and `identity_links_mv` has to read `events` and write `identity_links`, since a partial restore can bring back the records without them; its user has to be allowed to see them. It only reads, and asks ClickHouse over a connection of its own so that it does not wait behind inserts.

`POST /events` answers 503 until such a check has passed, because events stored before the migrations are complete could miss their identity links. The batch request runs the check itself, so nothing has to probe `/ready` first. The gate comes before the key check: while it is closed, a bad key also gets 503, not 401. While batches arrive, the check is repeated when its answer is 5 seconds old, or 1 second while the gate is closed, and the gate closes again if a store says that a migration, table or view is missing. A store that cannot answer does not close it: the lookup or the insert fails instead. About 5 seconds of batches can still be written without their identity links, and more for as long as ClickHouse cannot answer the check, so stop ingest while it is restored.

## Alternatives

- **Batching in the ingest process.** Rejected: each process would need its own size and timer settings, would batch only its own requests, and would hold more events in memory. ClickHouse batches the inserts of all processes.
- **The version in the path (`/v1/batch`).** Rejected: the version describes the message, not the resource, and a path per version makes one resource look like several.
- **A version header of our own.** Rejected: the media type already says what the body is, and HTTP has 415 for one that is not understood.
- **Reject the whole batch for one bad event.** Rejected: one bad event in an offline queue would block the good ones for ever.
- **A `sent_at` field to correct client clocks.** Rejected, see Time window.
- **Clamp timestamps into the window.** Rejected: the clamped value would depend on the time of the attempt, with the same effect on dedupe.
- **A list of allowed origins.** Rejected: it is configuration every operator would have to maintain, and it does not stop a client that is not a browser.
- **A slow password hash for keys.** Rejected: the secret is random and long, and the hash is computed on every request.
- **`sendBeacon` with the key in the body or URL.** Rejected: it puts the key in places that are logged, and needs a second way to authenticate.

## Consequences

- Identity links are separate per environment (ADR-0008), so a development or staging key cannot change how production events resolve. Two events that collapse under `FINAL` but carry different `anonymous_id`s leave both links behind; what that should mean is open.
- **A batch with very many refused events can stay unstored.** Each round of the safety net settles one event. If the checks miss a value that many events in one batch share, the rounds may not finish within the deadline: the batch is then answered 503 on every resend and its good events are not stored. It shows as repeated log entries with code 117. An SDK must bound its retries and then drop the batch, reporting it. The fix is a new check for that value. This limit is accepted.
- SDKs have to implement the table of statuses, send ids beyond 2^53 as strings, and keep `event_id`, `event_name`, `distinct_id` and `timestamp` unchanged across retries.
- A tracking plan can declare a property name containing `%2E`, which ingest rejects. Plan publication has to refuse such names.
- A revoked key can keep writing for up to 60 seconds.
- A bad `Content-Type` or an oversized body is only reported to a request with a valid key.
- Shutdown gives up after 8 seconds, so a batch that waits longer gets no response and is resent.
- Importing data older than a year needs a separate path, not yet designed.
- Creating keys needs a checkout of the repository; the ingest image alone cannot do it.
