import { createDb, requireDatabaseUrl } from "./client"
import {
  migrateAllDown,
  migrateDown,
  migrateToLatest,
  migrationStatus,
} from "./migrate"

const commands = ["up", "status", "down", "reset"] as const
type Command = (typeof commands)[number]

function isCommand(value: string | undefined): value is Command {
  return commands.some((c) => c === value)
}

async function main(): Promise<void> {
  const command = process.argv[2]
  if (!isCommand(command)) {
    throw new Error(`Usage: migrate <${commands.join("|")}>`)
  }
  const nodeEnv = process.env["NODE_ENV"]
  if ((command === "down" || command === "reset") && nodeEnv === "production") {
    throw new Error(`Refusing to run "${command}" when NODE_ENV=production`)
  }

  const db = createDb(requireDatabaseUrl())
  try {
    if (command === "up") {
      const applied = await migrateToLatest(db)
      console.log(
        applied.length ? `Applied: ${applied.join(", ")}` : "Up to date",
      )
    } else if (command === "down") {
      console.log(`Reverted: ${(await migrateDown(db)).join(", ") || "none"}`)
    } else if (command === "reset") {
      await migrateAllDown(db)
      console.log(`Applied: ${(await migrateToLatest(db)).join(", ")}`)
    } else {
      for (const m of await migrationStatus(db)) {
        console.log(`${m.appliedAt ? "applied" : "pending"}  ${m.name}`)
      }
    }
  } finally {
    await db.destroy()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
