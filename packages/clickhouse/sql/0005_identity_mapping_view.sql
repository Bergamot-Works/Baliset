CREATE VIEW IF NOT EXISTS identity_mapping AS
SELECT
    project_id,
    anonymous_id,
    winner.1 AS distinct_id,
    ids - 1 AS conflicting_ids,
    total_events - winner.2 AS conflicting_events
FROM
(
    SELECT
        project_id,
        anonymous_id,
        argMin((distinct_id, link_events), first_linked_at) AS winner,
        count() AS ids,
        sum(link_events) AS total_events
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
    GROUP BY project_id, anonymous_id
);
