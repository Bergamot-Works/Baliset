CREATE TABLE IF NOT EXISTS identity_overrides
(
    project_id UUID,
    environment LowCardinality(String),
    anonymous_id String,
    distinct_id String,
    unmerged_at DateTime64(3, 'UTC') DEFAULT now64(3),
    actor String DEFAULT ''
)
ENGINE = MergeTree
ORDER BY (project_id, environment, anonymous_id, distinct_id);
