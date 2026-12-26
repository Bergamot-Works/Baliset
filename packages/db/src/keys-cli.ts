import { parseArgs } from "node:util"

import { createApiKey, listApiKeys, revokeApiKey } from "./api-keys"
import { createDb, requireDatabaseUrl } from "./client"

const USAGE = `Usage:
  keys create [--project <slug>] [--environment <name>] [--name <label>] [--org <slug>]
  keys list [--org <slug>]
  keys revoke <id> [--org <slug>]`

const org = { type: "string" } as const

async function withDb(
  run: (db: ReturnType<typeof createDb>) => Promise<void>,
): Promise<void> {
  const db = createDb(requireDatabaseUrl())
  try {
    await run(db)
  } finally {
    await db.destroy()
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)

  if (command === "create") {
    const { values } = parseArgs({
      args,
      options: {
        project: { type: "string", default: "default" },
        environment: { type: "string", default: "development" },
        name: { type: "string", default: "default" },
        org,
      },
    })
    await withDb(async (db) => {
      const { id, key } = await createApiKey(db, values)
      // Only the key goes to stdout, so that a script can capture it.
      console.error(`Created key ${id}. It is shown only once:`)
      console.log(key)
    })
  } else if (command === "list") {
    const { values } = parseArgs({ args, options: { org } })
    await withDb(async (db) => {
      const keys = await listApiKeys(db, values)
      if (keys.length === 0) {
        console.log("No keys")
        return
      }
      console.table(
        keys.map(({ revokedAt, ...key }) => ({
          ...key,
          revoked: revokedAt?.toISOString() ?? "no",
        })),
      )
    })
  } else if (command === "revoke") {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { org },
    })
    const [id, ...rest] = positionals
    if (id === undefined || rest.length > 0) throw new Error(USAGE)
    await withDb(async (db) => {
      await revokeApiKey(db, { id, org: values.org })
      console.log(`Revoked key ${id}`)
    })
  } else {
    throw new Error(USAGE)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
