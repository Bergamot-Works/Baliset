-- One row per (project, environment, anonymous_id, distinct_id) link with its
-- earliest event time. No event counter: resent events and re-inserted events only repeat a
-- min() that is already stored, so they cannot change anything.
CREATE TABLE IF NOT EXISTS identity_links
(
    project_id UUID,
    environment LowCardinality(String),
    anonymous_id String,
    distinct_id String,
    first_linked_at SimpleAggregateFunction(min, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
ORDER BY (project_id, environment, anonymous_id, distinct_id);
