import { createClickHouse, redactUrl, requireClickHouseUrl } from "./client"
import { migrateToLatest, migrationStatus, resetDatabase } from "./migrate"

const commands = ["up", "status", "reset"] as const
type Command = (typeof commands)[number]

function isCommand(value: string | undefined): value is Command {
  return commands.some((c) => c === value)
}

async function main(): Promise<void> {
  const [command, ...flags] = process.argv.slice(2)
  if (!isCommand(command)) {
    throw new Error(
      `Usage: migrate <${commands.join("|")}> [--allow-non-local]\n  --allow-non-local  (reset only) skip the database name and host checks; production and the system databases (default, system, information_schema) are always refused`,
    )
  }
  const allowNonLocal = flags.includes("--allow-non-local")
  const unknown = flags.filter(
    (f) => !(command === "reset" && f === "--allow-non-local"),
  )
  if (unknown.length) {
    throw new Error(`Unknown option: ${unknown.join(" ")}`)
  }
  const url = requireClickHouseUrl()

  if (command === "reset") {
    console.log(`Resetting ${redactUrl(url)}`)
    const applied = await resetDatabase(url, { allowNonLocal })
    console.log(`Applied: ${applied.join(", ")}`)
    return
  }

  const client = createClickHouse(url)
  try {
    if (command === "up") {
      const applied = await migrateToLatest(client)
      console.log(
        applied.length ? `Applied: ${applied.join(", ")}` : "Up to date",
      )
    } else {
      // status creates the bookkeeping tables if they are missing.
      for (const m of await migrationStatus(client)) {
        console.log(`${m.applied ? "applied" : "pending"}  ${m.name}`)
      }
    }
  } finally {
    await client.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
