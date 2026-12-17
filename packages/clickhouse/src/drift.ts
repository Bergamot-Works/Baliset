// Pure comparison between the StoredEvent fields and the events table columns.
// Used by drift.test.ts; kept separate so it can be unit-tested without a
// database.

export interface FieldDescriptor {
  name: string
  // True when the field may be absent or null in StoredEvent.
  absentable: boolean
}

export interface ColumnRow {
  name: string
  type: string
  default_kind: string
}

export interface DriftConfig {
  // Field name -> ClickHouse type string as reported by system.columns.
  expectedTypes: Record<string, string>
  // Fields that intentionally are not columns.
  storedOnly: readonly string[]
  // Columns that intentionally have no field.
  columnOnly: readonly string[]
}

// Column types whose implicit empty value (empty object, empty map) already
// means absent, so an optional field needs no explicit DEFAULT on them.
const IMPLICIT_EMPTY_TYPES: readonly RegExp[] = [/^JSON$/, /^Map\(.*\)$/]

const hasImplicitEmpty = (type: string): boolean =>
  IMPLICIT_EMPTY_TYPES.some((re) => re.test(type))

export function findDrift(
  fields: readonly FieldDescriptor[],
  columns: readonly ColumnRow[],
  { expectedTypes, storedOnly, columnOnly }: DriftConfig,
): string[] {
  const problems: string[] = []
  const byColumn = new Map(columns.map((c) => [c.name, c]))
  const byField = new Map(fields.map((f) => [f.name, f]))

  for (const field of fields) {
    if (storedOnly.includes(field.name)) continue
    if (!byColumn.has(field.name)) {
      problems.push(
        `StoredEvent field "${field.name}" has no column in events. Add a migration that adds the column, or list the field in STORED_ONLY if it is intentionally not stored.`,
      )
    }
  }
  for (const column of columns) {
    if (columnOnly.includes(column.name)) continue
    if (!byField.has(column.name)) {
      problems.push(
        `Column "${column.name}" has no StoredEvent field. Add the field to StoredEvent, or list the column in COLUMN_ONLY if it is intentionally not an event field.`,
      )
    }
  }

  for (const field of fields) {
    if (!expectedTypes[field.name]) {
      problems.push(
        `StoredEvent field "${field.name}" has no entry in the expected type mapping. Add it to EXPECTED_TYPES in drift.test.ts.`,
      )
    }
  }

  for (const column of columns) {
    const expected = expectedTypes[column.name]
    if (expected !== undefined && column.type !== expected) {
      problems.push(
        `Column "${column.name}" has type ${column.type} but ${expected} is expected. Change the column type in a migration, or update EXPECTED_TYPES together with the StoredEvent field.`,
      )
    }
    if (/Nullable\(/.test(column.type)) {
      problems.push(
        `Column "${column.name}" is Nullable (${column.type}). Do not use Nullable; use a DEFAULT instead ('' means absent, 0 means unplanned).`,
      )
    }
    const field = byField.get(column.name)
    if (!field) continue
    const hasDefault = column.default_kind === "DEFAULT"
    if (field.absentable && !hasDefault && !hasImplicitEmpty(column.type)) {
      problems.push(
        `Column "${column.name}" maps to an optional or nullable field but has no DEFAULT (default_kind "${column.default_kind}"). Add a DEFAULT ('' means absent, 0 means unplanned; JSON and Map columns are exempt), or make the StoredEvent field required.`,
      )
    }
    if (!field.absentable && column.default_kind !== "") {
      problems.push(
        `Column "${column.name}" maps to a required field but has default_kind "${column.default_kind}". Remove the DEFAULT, or make the StoredEvent field optional.`,
      )
    }
  }
  return problems
}
