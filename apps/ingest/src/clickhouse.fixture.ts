// Test-only entry: asks the bundled ClickHouse package whether the database at
// CLICKHOUSE_URL is fully migrated.
import {
  allMigrationsApplied,
  createClickHouse,
  requireClickHouseUrl,
} from "@baliset/clickhouse"

const client = createClickHouse(requireClickHouseUrl(), { logging: false })

console.log(JSON.stringify({ migrated: await allMigrationsApplied(client) }))
await client.close()
