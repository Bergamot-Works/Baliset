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
ORDER BY (project_id, environment, toDate(timestamp), event_name, distinct_id, event_id);
