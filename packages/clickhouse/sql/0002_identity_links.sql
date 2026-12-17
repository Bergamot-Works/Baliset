CREATE TABLE IF NOT EXISTS identity_links
(
    project_id UUID,
    anonymous_id String,
    distinct_id String,
    first_linked_at SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    link_events SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
ORDER BY (project_id, anonymous_id, distinct_id);
