import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { migrationsDir, readMigrationFiles } from "./sql-files"

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "baliset-sql-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

describe("readMigrationFiles", () => {
  it("returns files sorted by name with a sha256 checksum of the bytes", () => {
    const dir = tempDir()
    writeFileSync(join(dir, "0002_b.sql"), "SELECT 2;\n")
    writeFileSync(join(dir, "0001_a.sql"), "SELECT 1;\n")
    const files = readMigrationFiles(dir)
    expect(files.map((f) => f.name)).toEqual(["0001_a.sql", "0002_b.sql"])
    expect(files[0]?.sql).toBe("SELECT 1;\n")
    expect(files[0]?.checksum).toBe(
      createHash("sha256").update("SELECT 1;\n").digest("hex"),
    )
  })

  it("throws a clear error for a badly named file", () => {
    const dir = tempDir()
    writeFileSync(join(dir, "0001_a.sql"), "SELECT 1")
    writeFileSync(join(dir, "notes.sql"), "SELECT 2")
    expect(() => readMigrationFiles(dir)).toThrow(
      `Invalid migration file name "notes.sql" in ${dir}: expected NNNN_snake_case.sql`,
    )
  })

  it("skips hidden files such as .DS_Store", () => {
    const dir = tempDir()
    writeFileSync(join(dir, ".DS_Store"), "x")
    writeFileSync(join(dir, "0001_a.sql"), "SELECT 1")
    expect(readMigrationFiles(dir).map((f) => f.name)).toEqual(["0001_a.sql"])
  })

  it("still throws for a visible stray file and names it", () => {
    const dir = tempDir()
    writeFileSync(join(dir, ".DS_Store"), "x")
    writeFileSync(join(dir, "notes.txt"), "x")
    expect(() => readMigrationFiles(dir)).toThrow(
      `Invalid migration file name "notes.txt" in ${dir}: expected NNNN_snake_case.sql`,
    )
  })

  it("names the offending file for a non-sql extension", () => {
    const dir = tempDir()
    writeFileSync(join(dir, "0001_a.txt"), "x")
    expect(() => readMigrationFiles(dir)).toThrow(
      `Invalid migration file name "0001_a.txt" in ${dir}: expected NNNN_snake_case.sql`,
    )
  })

  it("rejects a directory entry with a clear error", () => {
    const dir = tempDir()
    mkdirSync(join(dir, "0001_a.sql"))
    expect(() => readMigrationFiles(dir)).toThrow(
      `Migration entry "0001_a.sql" in ${dir} is not a regular file (directories and links are not allowed)`,
    )
  })

  it("rejects duplicate numeric prefixes", () => {
    const dir = tempDir()
    writeFileSync(join(dir, "0001_a.sql"), "SELECT 1")
    writeFileSync(join(dir, "0001_b.sql"), "SELECT 2")
    expect(() => readMigrationFiles(dir)).toThrow(
      `Duplicate migration number 0001: "0001_a.sql" and "0001_b.sql" in ${dir}`,
    )
  })

  it("reads the real migrations in order", () => {
    expect(isAbsolute(migrationsDir)).toBe(true)
    expect(readMigrationFiles(migrationsDir).map((f) => f.name)).toEqual([
      "0001_events.sql",
      "0002_identity_links.sql",
      "0003_identity_links_mv.sql",
      "0004_identity_overrides.sql",
      "0005_identity_mapping_view.sql",
      "0006_quarantined_events.sql",
      "0007_violations.sql",
      "0008_observed_events.sql",
    ])
  })
})
