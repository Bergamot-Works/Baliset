-- No identity view. Reads must use FINAL and received_at > now64(3) - INTERVAL 30 DAY
-- because TTL cleanup waits for merges. Round up for the second-resolution TTL.
CREATE TABLE IF NOT EXISTS quarantined_events
(
    project_id UUID,
    environment LowCardinality(String),
    event_id UUID,
    event_name LowCardinality(String),
    timestamp DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    distinct_id String,
    plan_version UInt32,
    payload String,
    rules Array(LowCardinality(String))
)
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(timestamp)
ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id)
TTL toDateTime(received_at + INTERVAL 999 MILLISECOND) + INTERVAL 30 DAY;
