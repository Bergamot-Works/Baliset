-- Read sum(count) grouped by every ordering column, even before parts merge.
CREATE TABLE IF NOT EXISTS violations
(
    project_id UUID,
    day Date,
    event_name LowCardinality(String),
    plan_version UInt32,
    rule LowCardinality(String),
    count UInt64
)
ENGINE = SummingMergeTree(count)
ORDER BY (project_id, day, event_name, plan_version, rule);
