import { createHash, randomBytes } from "node:crypto"

import type { Kysely, Transaction } from "kysely"

import type { DB } from "./types.generated"

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const PREFIX_LENGTH = 12

export function generateApiKey(): string {
  return `bls_${randomBytes(32).toString("base64url")}`
}

// A fast hash is enough: the key is a 256-bit random secret, not a password.
export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex")
}

/**
 * What each key gives access to, in the order of the keys, or undefined for an
 * unknown or revoked one.
 */
export async function findApiKeys(
  db: Kysely<DB>,
  keys: string[],
): Promise<({ projectId: string; environment: string } | undefined)[]> {
  const hashes = keys.map(hashApiKey)
  const rows = await db
    .selectFrom("api_keys")
    .innerJoin("environments", "environments.id", "api_keys.environment_id")
    .select([
      "api_keys.key_hash as hash",
      "api_keys.project_id as projectId",
      "environments.name as environment",
    ])
    // One parameter for all of them: a query can have at most 65,535.
    .where("api_keys.key_hash", "=", (eb) => eb.fn.any(eb.val(hashes)))
    .where("api_keys.revoked_at", "is", null)
    .execute()
  const found = new Map(rows.map(({ hash, ...access }) => [hash, access]))
  return hashes.map((hash) => found.get(hash))
}

interface Organization {
  id: string
  slug: string
}

// The one organization a key command acts in: the named one, or the only one.
async function requireOrganization(
  db: Kysely<DB>,
  slug: string | undefined,
): Promise<Organization> {
  const [organization, another] = await db
    .selectFrom("organizations")
    .select(["id", "slug"])
    .$if(slug !== undefined, (query) => query.where("slug", "=", slug ?? ""))
    .limit(2)
    .execute()
  if (another) {
    throw new Error("There are several organizations: name one with --org")
  }
  if (!organization) {
    throw new Error(
      slug === undefined
        ? "There is no organization yet"
        : "No organization has the slug given with --org",
    )
  }
  return organization
}

async function hasOrganization(db: Kysely<DB>): Promise<boolean> {
  const row = await db
    .selectFrom("organizations")
    .select("id")
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

// The inserts below do nothing if the row exists, also when a concurrent
// command has just created it, and the row is then read back.

async function createDefaultOrganization(
  trx: Transaction<DB>,
): Promise<Organization> {
  await trx
    .insertInto("organizations")
    .values({ name: "default", slug: "default" })
    .onConflict((conflict) => conflict.column("slug").doNothing())
    .execute()
  return requireOrganization(trx, "default")
}

async function ensureProject(
  trx: Transaction<DB>,
  organizationId: string,
  slug: string,
): Promise<string> {
  await trx
    .insertInto("projects")
    .values({ organization_id: organizationId, name: slug, slug })
    .onConflict((conflict) =>
      conflict.columns(["organization_id", "slug"]).doNothing(),
    )
    .execute()
  const { id } = await trx
    .selectFrom("projects")
    .select("id")
    .where("organization_id", "=", organizationId)
    .where("slug", "=", slug)
    .executeTakeFirstOrThrow()
  return id
}

async function ensureEnvironment(
  trx: Transaction<DB>,
  organizationId: string,
  projectId: string,
  name: string,
): Promise<string> {
  await trx
    .insertInto("environments")
    .values({ organization_id: organizationId, project_id: projectId, name })
    .onConflict((conflict) =>
      conflict.columns(["project_id", "name"]).doNothing(),
    )
    .execute()
  const { id } = await trx
    .selectFrom("environments")
    .select("id")
    .where("project_id", "=", projectId)
    .where("name", "=", name)
    .executeTakeFirstOrThrow()
  return id
}

function assertName(label: string, value: string): void {
  // Counted in code points, like length() in the database constraint.
  const length = [...value].length
  if (length < 1 || length > 200) {
    throw new Error(`The ${label} must have 1 to 200 characters`)
  }
}

/**
 * Creates a key, and the project and environment if they are missing. The
 * organization `default` is created only if there is no organization at all.
 * Resolves after commit; the key is not stored and cannot be shown again.
 */
export async function createApiKey(
  db: Kysely<DB>,
  {
    project,
    environment,
    name,
    org,
  }: { project: string; environment: string; name: string; org?: string },
): Promise<{ id: string; key: string }> {
  if (!SLUG.test(project)) {
    throw new Error(
      "The project slug must be 1 to 63 lowercase letters, digits or hyphens, and not start with a hyphen",
    )
  }
  assertName("environment name", environment)
  assertName("key name", name)

  return db.transaction().execute(async (trx) => {
    const organization =
      (org ?? "default") === "default" && !(await hasOrganization(trx))
        ? await createDefaultOrganization(trx)
        : await requireOrganization(trx, org)
    const projectId = await ensureProject(trx, organization.id, project)
    const environmentId = await ensureEnvironment(
      trx,
      organization.id,
      projectId,
      environment,
    )
    const key = generateApiKey()
    const keyPrefix = key.slice(0, PREFIX_LENGTH)
    const { id } = await trx
      .insertInto("api_keys")
      .values({
        organization_id: organization.id,
        project_id: projectId,
        environment_id: environmentId,
        name,
        key_prefix: keyPrefix,
        key_hash: hashApiKey(key),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
    await recordKeyChange(trx, "api_key.create", {
      id,
      organizationId: organization.id,
      projectId,
      keyPrefix,
    })
    return { id, key }
  })
}

export async function listApiKeys(
  db: Kysely<DB>,
  { org }: { org?: string } = {},
): Promise<
  {
    id: string
    project: string
    environment: string
    name: string
    prefix: string
    revokedAt: Date | null
  }[]
> {
  const organization = await requireOrganization(db, org)
  return db
    .selectFrom("api_keys")
    .innerJoin("projects", "projects.id", "api_keys.project_id")
    .innerJoin("environments", "environments.id", "api_keys.environment_id")
    .select([
      "api_keys.id",
      "projects.slug as project",
      "environments.name as environment",
      "api_keys.name",
      "api_keys.key_prefix as prefix",
      "api_keys.revoked_at as revokedAt",
    ])
    .where("api_keys.organization_id", "=", organization.id)
    .orderBy("api_keys.created_at")
    .orderBy("api_keys.id")
    .execute()
}

/** Revokes an active key of the organization; fails if there is no such key. */
export async function revokeApiKey(
  db: Kysely<DB>,
  { id, org }: { id: string; org?: string },
): Promise<void> {
  // The value is not repeated: it may be a key pasted by mistake.
  if (!UUID.test(id)) throw new Error("The key id must be a UUID")

  await db.transaction().execute(async (trx) => {
    const organization = await requireOrganization(trx, org)
    const revoked = await trx
      .updateTable("api_keys")
      .set((eb) => ({ revoked_at: eb.fn<Date>("now") }))
      .where("id", "=", id)
      .where("organization_id", "=", organization.id)
      .where("revoked_at", "is", null)
      .returning(["project_id", "key_prefix"])
      .executeTakeFirst()
    if (!revoked) {
      throw new Error(
        `No active key has this id in the organization ${organization.slug}`,
      )
    }
    await recordKeyChange(trx, "api_key.revoke", {
      id,
      organizationId: organization.id,
      projectId: revoked.project_id,
      keyPrefix: revoked.key_prefix,
    })
  })
}

async function recordKeyChange(
  trx: Transaction<DB>,
  action: "api_key.create" | "api_key.revoke",
  key: {
    id: string
    organizationId: string
    projectId: string
    keyPrefix: string
  },
): Promise<void> {
  await trx
    .insertInto("audit_log")
    .values({
      organization_id: key.organizationId,
      project_id: key.projectId,
      actor_type: "system",
      action,
      target_type: "api_key",
      target_id: key.id,
      details: { key_prefix: key.keyPrefix },
    })
    .execute()
}
