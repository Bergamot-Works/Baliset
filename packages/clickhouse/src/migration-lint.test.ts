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

// Replaces the contents of string literals and quoted identifiers so keyword
// scans never see text inside them (a COMMENT 'drop column b' is not DDL).
function maskStrings(code: string): string {
  return code.replace(/(['"`])(?:\\.|(?!\1).)*\1/gs, (m) => {
    const q = m[0] ?? ""
    return `${q}${"_".repeat(m.length - 2)}${q}`
  })
}

// Splits on commas that are outside parentheses (strings are already masked).
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "(") depth++
    else if (c === ")") depth--
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((p) => p.trim())
}

const ALTER_PREFIX = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?[\w.`_]+\s+/i
const GUARDED_COMMAND =
  /^(ADD|DROP|MODIFY|RENAME|CLEAR|COMMENT)\s+(?:COLUMN|INDEX|PROJECTION|CONSTRAINT)\s+IF\s+(NOT\s+)?EXISTS\s/i

// Problems that make a migration unsafe to re-run, or not a single statement.
// DDL that cannot be made idempotent needs a guarded check in the runner; none
// exists yet, so such a file must fail here.
function lint(sql: string): string[] {
  const problems: string[] = []
  const { code, semicolons } = scan(sql)
  const trimmed = maskStrings(code).trim()
  const trailing = trimmed.endsWith(";") ? 1 : 0
  if (trimmed === "") problems.push("file has no statement")
  if (semicolons - trailing > 0) problems.push("more than one statement")
  // Allowlist: anything that is not one of these forms fails.
  if (/^CREATE\b/i.test(trimmed)) {
    if (
      !/^CREATE\s+(?:(?:MATERIALIZED|TEMPORARY|LIVE|WINDOW)\s+)?(?:TABLE|VIEW|DATABASE|DICTIONARY|FUNCTION)\s+IF\s+NOT\s+EXISTS\s/i.test(
        trimmed,
      )
    ) {
      problems.push("CREATE without IF NOT EXISTS")
    }
  } else if (/^DROP\b/i.test(trimmed)) {
    if (!/^DROP\s+\w+\s+IF\s+EXISTS\s/i.test(trimmed)) {
      problems.push("DROP without IF EXISTS")
    }
  } else if (/^ALTER\s+TABLE\b/i.test(trimmed)) {
    const body = trimmed.replace(/;\s*$/, "")
    const prefix = ALTER_PREFIX.exec(body)
    if (!prefix) {
      problems.push("ALTER TABLE not understood")
    } else {
      for (const command of splitTopLevel(body.slice(prefix[0].length))) {
        const m = GUARDED_COMMAND.exec(command)
        const verb = m?.[1]?.toUpperCase()
        const wantsNot = verb === "ADD"
        if (!m || (m[2] !== undefined) !== wantsNot) {
          problems.push(`ALTER sub-command is not guarded: ${command}`)
        }
      }
    }
  } else {
    problems.push("statement is not CREATE/DROP/ALTER with an idempotent guard")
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

  it.each([
    "CREATE TABLE IF NOT EXISTS a (x Int8)",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO t AS SELECT 1",
    "DROP TABLE IF EXISTS t",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a Int8",
    "ALTER TABLE t DROP COLUMN IF EXISTS a",
    "ALTER TABLE t ADD INDEX IF NOT EXISTS i x TYPE minmax GRANULARITY 1",
    "ALTER TABLE t DROP INDEX IF EXISTS i",
    "ALTER TABLE t MODIFY COLUMN IF EXISTS b Int8",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a Int8, MODIFY COLUMN IF EXISTS b Int8",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a Decimal(10, 2) DEFAULT 1, DROP COLUMN IF EXISTS b",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a String COMMENT 'drop column b, reset setting x'",
  ])("accepts: %s", (sql) => {
    expect(lint(sql)).toEqual([])
  })

  it.each([
    "CREATE TABLE t (a Int8)",
    "CREATE OR REPLACE TABLE t (a Int8)",
    "DROP TABLE t",
    "ALTER TABLE t ADD COLUMN a Int8",
    "ALTER TABLE t ADD INDEX i x TYPE minmax GRANULARITY 1",
    "ALTER TABLE t DROP INDEX i",
    "ALTER TABLE t MODIFY COLUMN a Int8",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a Int8, DROP COLUMN b",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a String, RESET SETTING x",
    "ALTER TABLE t DELETE WHERE 1",
    "RENAME TABLE a TO b",
    "EXCHANGE TABLES a AND b",
    "TRUNCATE TABLE t",
    "INSERT INTO t VALUES (1)",
    "DETACH TABLE t",
    "SYSTEM FLUSH LOGS",
    "CREATE TABLE IF NOT EXISTS a (x Int8); SELECT 1",
    "",
  ])("rejects: %s", (sql) => {
    expect(lint(sql)).not.toEqual([])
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
