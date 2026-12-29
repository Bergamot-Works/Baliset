# Ingest service

Accepts event batches at `POST /events` and writes them to ClickHouse. Requests, answers and retries are defined in the [batch ingest contract](../../docs/adr/0013-batch-ingest-contract.md).

## Environment

| Variable         | Default     | Meaning                                                        |
| ---------------- | ----------- | -------------------------------------------------------------- |
| `CLICKHOUSE_URL` | required    | HTTP(S) URL with credentials and database; optional settings   |
| `DATABASE_URL`   | required    | `postgres://` URL with credentials and database                |
| `HOST`           | `127.0.0.1` | Address to listen on                                           |
| `PORT`           | `3001`      | Port to listen on                                              |
| `LOG_LEVEL`      | `info`      | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |

## Batch size and flush interval

Ingest inserts each batch with ClickHouse [asynchronous inserts](https://clickhouse.com/docs/optimize/asynchronous-inserts). ClickHouse collects the rows of concurrent requests in a buffer, writes the buffer as one part, and only then answers. Ingest answers 200 after that, so it never acknowledges events that are only in memory.

The buffer is flushed when it reaches a size or a time limit, whichever comes first. To change the limits, add `ch_<setting>=<value>` to `CLICKHOUSE_URL`, or set them in the ClickHouse user's settings profile.

| Setting                                  | Default in ClickHouse 25.8 | Meaning                                              |
| ---------------------------------------- | -------------------------- | ---------------------------------------------------- |
| `async_insert_max_data_size`             | `10485760` (10 MiB)        | Batch size: flush once this much unparsed data waits |
| `async_insert_busy_timeout_max_ms`       | `200`                      | Flush interval: longest wait before a flush          |
| `async_insert_busy_timeout_min_ms`       | `50`                       | Shortest wait when the interval adapts               |
| `async_insert_use_adaptive_busy_timeout` | `1`                        | Varies the wait between the two limits with the load |

With the adaptive timeout on, raising the maximum alone may change nothing while traffic is light. For a fixed interval of one second (add your credentials to the URL):

```
CLICKHOUSE_URL=http://localhost:8123/baliset?ch_async_insert_use_adaptive_busy_timeout=0&ch_async_insert_busy_timeout_max_ms=1000
```

Quote the URL in a shell, because of the `&`.

- A longer interval makes fewer, larger parts, and every answer waits longer. Keep it well below 6 seconds, the deadline for all writes of a batch, or batches get 503.
- The settings above do not limit what a client sends. A request holds 1 to 500 events in at most 1 MiB.
- `async_insert`, `wait_for_async_insert` and the settings that control how values are stored are fixed by ingest and cannot be changed here.
- A misspelled setting is refused by ClickHouse, not at startup: check `GET /ready` and send a test batch after a change.

## Backpressure

When ClickHouse is slow, batches wait, and ingest refuses new work instead of queueing without limit. These limits are fixed, and apply to each process.

| Limit                                   | Value     | When it is reached             |
| --------------------------------------- | --------- | ------------------------------ |
| Request bodies being checked or written | 32 MiB    | 503 for further batches        |
| Open requests to ClickHouse             | 100       | Further inserts wait, then 503 |
| All ClickHouse writes of one batch      | 6 seconds | 503                            |

A small batch counts as 16 KiB towards the first limit. `max_open_connections` in `CLICKHOUSE_URL` changes the second.

Every such 503 has the code `unavailable` and `Retry-After: 5`. The client resends the same batch with backoff, keeping each event's `event_id`, `event_name`, `distinct_id` and `timestamp`, so events that were already written are deduplicated ([ADR-0008](../../docs/adr/0008-clickhouse-tables-and-migrations.md)); violation counts can increase. The server does not retry by itself.
