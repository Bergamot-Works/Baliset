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
  const names = readdirSync(dir).sort()
  return names.map((name) => {
    if (!MIGRATION_NAME.test(name)) {
      throw new Error(
        `Invalid migration file name "${name}" in ${dir}: expected NNNN_snake_case.sql`,
      )
    }
    const bytes = readFileSync(join(dir, name))
    return {
      name,
      sql: bytes.toString("utf8"),
      checksum: createHash("sha256").update(bytes).digest("hex"),
    }
  })
}
