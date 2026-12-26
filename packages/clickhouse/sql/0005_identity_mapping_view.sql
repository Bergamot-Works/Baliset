-- First link wins by event timestamp; equal timestamps go to the smaller
-- distinct_id. A late link with an earlier timestamp takes over, and the result
-- does not depend on insert order or merges. Overridden links are left out
-- first, so suppressing the winner promotes the next link. conflicting_ids is
-- the number of other distinct_ids linked to the same anonymous_id.
CREATE VIEW IF NOT EXISTS identity_mapping AS
SELECT
    project_id,
    environment,
    anonymous_id,
    winner AS distinct_id,
    ids - 1 AS conflicting_ids
FROM
(
    SELECT
        project_id,
        environment,
        anonymous_id,
        argMin(distinct_id, (first_linked_at, distinct_id)) AS winner,
        count() AS ids
    FROM
    (
        SELECT
            project_id,
            environment,
            anonymous_id,
            distinct_id,
            min(first_linked_at) AS first_linked_at
        FROM identity_links
        WHERE (project_id, environment, anonymous_id, distinct_id) NOT IN (
            SELECT project_id, environment, anonymous_id, distinct_id FROM identity_overrides
        )
        GROUP BY project_id, environment, anonymous_id, distinct_id
    )
    GROUP BY project_id, environment, anonymous_id
);
