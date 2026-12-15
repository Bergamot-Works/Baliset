import type { Migration, MigrationProvider } from "kysely/migration"

import * as helpers from "./0001-helpers"
import * as tenancy from "./0002-tenancy"
import * as identity from "./0003-identity"
import * as trackingPlans from "./0004-tracking-plans"
import * as reporting from "./0005-reporting"
import * as audit from "./0006-audit"
import * as plugins from "./0007-plugins"

// Names sort in application order. A migration is never renamed or reordered once
// released; see docs/policy/migrations.md.
const migrations: Record<string, Migration> = {
  "0001-helpers": helpers,
  "0002-tenancy": tenancy,
  "0003-identity": identity,
  "0004-tracking-plans": trackingPlans,
  "0005-reporting": reporting,
  "0006-audit": audit,
  "0007-plugins": plugins,
}

export const migrationProvider: MigrationProvider = {
  getMigrations: () => Promise.resolve(migrations),
}
