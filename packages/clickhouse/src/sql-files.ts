import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export interface MigrationFile {
  name: string
  sql: string
  checksum: string
}

const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/

export const migrationsDir = fileURLToPath(new URL("../sql", import.meta.url))

// Reads every migration file in dir, sorted by name. The checksum is the sha256
// of the file bytes, so any edit to an applied file is detectable.
export function readMigrationFiles(dir: string): MigrationFile[] {
  // Hidden entries (.DS_Store and the like) are not migrations and are skipped.
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const seenPrefix = new Map<string, string>()
  return entries.map((entry) => {
    const { name } = entry
    if (!entry.isFile()) {
      throw new Error(
        `Migration entry "${name}" in ${dir} is not a regular file (directories and links are not allowed)`,
      )
    }
    if (!MIGRATION_NAME.test(name)) {
      throw new Error(
        `Invalid migration file name "${name}" in ${dir}: expected NNNN_snake_case.sql`,
      )
    }
    const prefix = name.slice(0, 4)
    const other = seenPrefix.get(prefix)
    if (other !== undefined) {
      throw new Error(
        `Duplicate migration number ${prefix}: "${other}" and "${name}" in ${dir}`,
      )
    }
    seenPrefix.set(prefix, name)
    const bytes = readFileSync(join(dir, name))
    return {
      name,
      sql: bytes.toString("utf8"),
      checksum: createHash("sha256").update(bytes).digest("hex"),
    }
  })
}
