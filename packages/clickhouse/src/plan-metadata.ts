import type { ClickHouseClient } from "@clickhouse/client"

import { ObservedEvent, ViolationRollup } from "@baliset/schema"

export async function readObserved(
  client: ClickHouseClient,
  project_id: string,
) {
  const result = await client.query({
    query: `SELECT project_id, event_name,
        min(first_time) AS first_seen, max(last_type.1) AS last_seen,
        groupArrayIf((property_name, last_type.2), property_name != '') AS pairs
      FROM (
        SELECT project_id, event_name, property_name,
          min(first_seen) AS first_time, max(latest) AS last_type
        FROM observed_events WHERE project_id = {project_id:UUID}
        GROUP BY project_id, event_name, property_name
      )
      GROUP BY project_id, event_name ORDER BY event_name`,
    query_params: { project_id },
    format: "JSONEachRow",
    clickhouse_settings: { date_time_output_format: "iso" },
  })
  const rows = await result.json<{ pairs: [string, string][] }>()
  return rows.map(({ pairs, ...event }) =>
    ObservedEvent.parse({ ...event, properties: Object.fromEntries(pairs) }),
  )
}

export async function readViolations(
  client: ClickHouseClient,
  project_id: string,
  day: string,
) {
  const result = await client.query({
    query: `SELECT project_id, day, event_name,
        nullIf(plan_version, 0) AS version, rule, sum(count) AS total
      FROM violations WHERE project_id = {project_id:UUID} AND day = {day:Date}
      GROUP BY project_id, day, event_name, plan_version, rule`,
    query_params: { project_id, day },
    format: "JSONEachRow",
  })
  const rows = await result.json<{ version: number | null; total: string }>()
  return rows.map(({ version, total, ...row }) =>
    ViolationRollup.parse({
      ...row,
      plan_version: version,
      count: Number(total),
    }),
  )
}
