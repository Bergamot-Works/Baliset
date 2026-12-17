CREATE VIEW IF NOT EXISTS identity_mapping AS
SELECT
    project_id,
    anonymous_id,
    argMin(distinct_id, first_linked_at) AS distinct_id,
    count() - 1 AS conflicting_ids,
    sum(link_events) - argMin(link_events, first_linked_at) AS conflicting_events
FROM
(
    SELECT
        project_id,
        anonymous_id,
        distinct_id,
        min(first_linked_at) AS first_linked_at,
        sum(link_events) AS link_events
    FROM identity_links
    WHERE (project_id, anonymous_id, distinct_id) NOT IN (
        SELECT project_id, anonymous_id, distinct_id FROM identity_overrides
    )
    GROUP BY project_id, anonymous_id, distinct_id
)
GROUP BY project_id, anonymous_id;
