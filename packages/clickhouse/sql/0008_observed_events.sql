-- Empty key records the name even when no property has a concrete type.
-- Tuple max selects the latest type and breaks same-millisecond ties by type.
CREATE TABLE IF NOT EXISTS observed_events
(
    project_id UUID,
    event_name LowCardinality(String),
    property_name String,
    first_seen SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    latest SimpleAggregateFunction(max, Tuple(DateTime64(3, 'UTC'), String))
)
ENGINE = AggregatingMergeTree
ORDER BY (project_id, event_name, property_name);
