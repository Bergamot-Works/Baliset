import { describe, expect, it } from "vitest"

import { migrationsDir, readMigrationFiles } from "./sql-files"

// Scans SQL once, skipping string literals and removing comments. Returns the
// code (strings kept) and the number of `;` found outside strings.
function scan(sql: string): { code: string; semicolons: number } {
  let code = ""
  let semicolons = 0
  let i = 0
  while (i < sql.length) {
    const c = sql[i] ?? ""
    const next = sql[i + 1]
    if (c === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++
    } else if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2)
      i = end === -1 ? sql.length : end + 2
      code += " "
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1
      while (j < sql.length && sql[j] !== c) {
        j += sql[j] === "\\" || (sql[j] === c && sql[j + 1] === c) ? 2 : 1
      }
      code += sql.slice(i, j + 1)
      i = j + 1
    } else {
      if (c === ";") semicolons++
      code += c
      i++
    }
  }
  return { code, semicolons }
}

// Problems that make a migration unsafe to re-run, or not a single statement.
// DDL that cannot be made idempotent needs a guarded check in the runner; none
// exists yet, so such a file must fail here.
function lint(sql: string): string[] {
  const problems: string[] = []
  const { code, semicolons } = scan(sql)
  const trimmed = code.trim()
  const trailing = trimmed.endsWith(";") ? 1 : 0
  if (trimmed === "") problems.push("file has no statement")
  if (semicolons - trailing > 0) problems.push("more than one statement")
  if (
    /^CREATE\b/i.test(trimmed) &&
    !/^CREATE\s+(?:(?:MATERIALIZED|TEMPORARY|LIVE|WINDOW)\s+)?(?:TABLE|VIEW|DATABASE|DICTIONARY|FUNCTION)\s+IF\s+NOT\s+EXISTS\s/i.test(
      trimmed,
    )
  ) {
    problems.push("CREATE without IF NOT EXISTS")
  }
  if (
    /^DROP\b/i.test(trimmed) &&
    !/^DROP\s+\w+\s+IF\s+EXISTS\s/i.test(trimmed)
  ) {
    problems.push("DROP without IF EXISTS")
  }
  if (/^ALTER\b/i.test(trimmed)) {
    for (const m of trimmed.matchAll(
      /\b(ADD|DROP|MODIFY|RENAME|CLEAR|COMMENT)\s+COLUMN\s+(IF\s+(NOT\s+)?EXISTS\s+)?/gi,
    )) {
      const verb = (m[1] ?? "").toUpperCase()
      const guard = m[2]
      const wantsNot = verb === "ADD"
      if (!guard || /NOT/i.test(guard) !== wantsNot) {
        problems.push(`ALTER ${verb} COLUMN without the right IF [NOT] EXISTS`)
      }
    }
  }
  return problems
}

describe("migration lint (self-check)", () => {
  it("accepts a guarded single statement with comments and a trailing ;", () => {
    expect(
      lint(
        "-- a; b\n/* c; */ CREATE TABLE IF NOT EXISTS t (s String DEFAULT ';');",
      ),
    ).toEqual([])
  })

  it("flags unguarded or multiple statements", () => {
    expect(lint("CREATE TABLE t (a Int8)")).toContain(
      "CREATE without IF NOT EXISTS",
    )
    expect(lint("DROP TABLE t")).toContain("DROP without IF EXISTS")
    expect(lint("ALTER TABLE t ADD COLUMN a Int8")).toHaveLength(1)
    expect(lint("ALTER TABLE t DROP COLUMN IF EXISTS a")).toEqual([])
    expect(lint("ALTER TABLE t ADD COLUMN IF NOT EXISTS a Int8")).toEqual([])
    expect(lint("CREATE TABLE IF NOT EXISTS a (x Int8); SELECT 1")).toContain(
      "more than one statement",
    )
  })
})

describe("migration files in sql/", () => {
  const files = readMigrationFiles(migrationsDir)

  it("has files to check", () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it.each(files.map((f) => [f.name, f.sql] as const))(
    "%s is one idempotent statement",
    (_name, sql) => {
      expect(lint(sql)).toEqual([])
    },
  )
})
