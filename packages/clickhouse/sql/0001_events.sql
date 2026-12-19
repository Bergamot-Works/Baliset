-- The sort key puts event_name before the date: funnels read about 7 to 10 times
-- less data at 10M rows and about 2.6 to 3.7 times less at 100M rows. Stored size
-- is 5 to 12 percent larger depending on scale. Monthly partitions stay for
-- retention drops. Every FINAL read must set
-- do_not_merge_across_partitions_select_final = 1 (safe because the sort key
-- contains toDate(timestamp), so duplicates share a month; re-check if the key
-- changes), otherwise partitioned FINAL reads are several times slower.
CREATE TABLE IF NOT EXISTS events
(
    project_id UUID,
    environment LowCardinality(String),
    event_id UUID,
    event_name LowCardinality(String),
    timestamp DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    distinct_id String,
    anonymous_id String DEFAULT '' COMMENT 'Empty string means absent (no Nullable).',
    session_id String DEFAULT '' COMMENT 'Empty string means absent (no Nullable).',
    properties JSON,
    user_properties JSON,
    groups Map(String, String),
    context JSON,
    plan_version UInt32 DEFAULT 0 COMMENT '0 means unplanned; plan versions are positive (no Nullable).'
)
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(timestamp)
ORDER BY (project_id, environment, event_name, toDate(timestamp), distinct_id, event_id);
