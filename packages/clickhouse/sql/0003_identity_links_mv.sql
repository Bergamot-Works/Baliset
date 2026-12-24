-- A link needs both ids present and different. A self-link (anonymous_id =
-- distinct_id, what an SDK sends before login) carries no information and
-- would win first-link-wins before the real login link arrives.
-- A link stays in its environment, so that a development key cannot change who
-- production events belong to.
-- Only the earliest event time is kept; no event count (see 0002).
CREATE MATERIALIZED VIEW IF NOT EXISTS identity_links_mv TO identity_links AS
SELECT
    project_id,
    environment,
    anonymous_id,
    distinct_id,
    min(timestamp) AS first_linked_at
FROM events
WHERE anonymous_id != '' AND distinct_id != '' AND anonymous_id != distinct_id
GROUP BY project_id, environment, anonymous_id, distinct_id;
