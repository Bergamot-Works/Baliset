import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { sql } from "kysely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createApiKey,
  findApiKeys,
  generateApiKey,
  hashApiKey,
  listApiKeys,
  revokeApiKey,
} from "./api-keys"
import { type TempDatabase, withTempDatabase } from "./testing"

const find = async (db: Parameters<typeof findApiKeys>[0], key: string) =>
  (await findApiKeys(db, [key]))[0]

describe("key format", () => {
  it("is bls_ plus 32 random bytes in base64url", () => {
    const key = generateApiKey()
    expect(key).toMatch(/^bls_[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(key.slice(4), "base64url")).toHaveLength(32)
    expect(generateApiKey()).not.toBe(key)
  })

  it("is hashed with SHA-256 in hex", () => {
    expect(hashApiKey("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )
  })
})

describe.skipIf(!process.env["DATABASE_URL"])("against Postgres", () => {
  let temp: TempDatabase
  beforeEach(async () => {
    temp = await withTempDatabase()
  })
  afterEach(() => temp.dispose())

  const defaults = {
    project: "default",
    environment: "development",
    name: "default",
  }

  async function addOrg(slug: string) {
    await temp.db
      .insertInto("organizations")
      .values({ name: slug, slug })
      .execute()
  }

  async function counts() {
    const { rows } = await sql`
      select
        (select count(*)::int from organizations) as organizations,
        (select count(*)::int from projects) as projects,
        (select count(*)::int from environments) as environments,
        (select count(*)::int from api_keys) as keys,
        (select count(*)::int from audit_log) as audit
    `.execute(temp.db)
    return rows[0]
  }

  it("creates organization, project and environment once, and stores no secret", async () => {
    const first = await createApiKey(temp.db, defaults)
    await createApiKey(temp.db, defaults)
    expect(await counts()).toEqual({
      organizations: 1,
      projects: 1,
      environments: 1,
      keys: 2,
      audit: 2,
    })
    const org = await temp.db
      .selectFrom("organizations")
      .selectAll()
      .executeTakeFirstOrThrow()
    expect(org.slug).toBe("default")
    const project = await temp.db
      .selectFrom("projects")
      .selectAll()
      .executeTakeFirstOrThrow()
    expect(project).toMatchObject({ slug: "default", name: "default" })
    const row = await temp.db
      .selectFrom("api_keys")
      .selectAll()
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow()
    expect(row.key_hash).toBe(hashApiKey(first.key))
    expect(row.key_prefix).toBe(first.key.slice(0, 12))
    const audit = await temp.db.selectFrom("audit_log").selectAll().execute()
    expect(audit[0]).toMatchObject({
      organization_id: org.id,
      project_id: project.id,
      actor_type: "system",
      action: "api_key.create",
      target_type: "api_key",
      target_id: first.id,
    })
    expect(JSON.stringify([row, audit])).not.toContain(first.key)
  })

  it("survives two first keys created at the same time", async () => {
    await Promise.all([
      createApiKey(temp.db, defaults),
      createApiKey(temp.db, defaults),
    ])
    expect(await counts()).toMatchObject({
      organizations: 1,
      projects: 1,
      environments: 1,
      keys: 2,
    })
  })

  it("takes no keys, or more than a query can have parameters", async () => {
    expect(await findApiKeys(temp.db, [])).toEqual([])

    const many = Array.from({ length: 70_000 }, generateApiKey)

    expect(await findApiKeys(temp.db, many)).toHaveLength(70_000)
  })

  it("finds several keys at once, each at its place", async () => {
    const a = await createApiKey(temp.db, defaults)
    const b = await createApiKey(temp.db, {
      ...defaults,
      environment: "staging",
    })

    expect(
      await findApiKeys(temp.db, [b.key, generateApiKey(), a.key]),
    ).toMatchObject([
      { environment: "staging" },
      undefined,
      { environment: defaults.environment },
    ])
  })

  it("finds the project and environment of a key until it is revoked", async () => {
    const { id, key } = await createApiKey(temp.db, {
      ...defaults,
      environment: "staging",
    })
    const { id: projectId } = await temp.db
      .selectFrom("projects")
      .select("id")
      .executeTakeFirstOrThrow()
    expect(await find(temp.db, key)).toEqual({
      projectId,
      environment: "staging",
    })
    expect(await find(temp.db, generateApiKey())).toBeUndefined()

    await revokeApiKey(temp.db, { id })
    expect(await find(temp.db, key)).toBeUndefined()
    const audit = await temp.db
      .selectFrom("audit_log")
      .selectAll()
      .where("action", "=", "api_key.revoke")
      .execute()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      actor_type: "system",
      project_id: projectId,
      target_id: id,
    })

    // A second revocation changes and records nothing.
    await expect(revokeApiKey(temp.db, { id })).rejects.toThrow(
      /no active key/i,
    )
    expect(await counts()).toMatchObject({ audit: 2 })
  })

  it("rejects bad input before writing anything", async () => {
    for (const project of ["Bad", "-a", "", "a".repeat(64), "a\n"]) {
      await expect(
        createApiKey(temp.db, { ...defaults, project }),
      ).rejects.toThrow(/project slug/i)
    }
    await expect(
      createApiKey(temp.db, { ...defaults, environment: "" }),
    ).rejects.toThrow(/environment/i)
    await expect(
      createApiKey(temp.db, { ...defaults, name: "a".repeat(201) }),
    ).rejects.toThrow(/name/i)
    await expect(
      createApiKey(temp.db, { ...defaults, org: "missing" }),
    ).rejects.toThrow(/organization/i)
    await expect(revokeApiKey(temp.db, { id: "nope" })).rejects.toThrow(/uuid/i)
    expect(await counts()).toMatchObject({ organizations: 0, audit: 0 })
  })

  it("uses the only organization, whatever its slug", async () => {
    await addOrg("acme")
    await createApiKey(temp.db, defaults)
    expect(await counts()).toMatchObject({ organizations: 1, keys: 1 })
  })

  it("accepts --org default for the first organization, and no other name", async () => {
    await expect(
      createApiKey(temp.db, { ...defaults, org: "acme" }),
    ).rejects.toThrow(/no organization has the slug/i)
    expect(await counts()).toMatchObject({ organizations: 0 })

    await createApiKey(temp.db, { ...defaults, org: "default" })
    expect(await listApiKeys(temp.db, { org: "default" })).toHaveLength(1)
  })

  it("does not create organization default next to another one", async () => {
    await addOrg("acme")
    await expect(
      createApiKey(temp.db, { ...defaults, org: "default" }),
    ).rejects.toThrow(/no organization has the slug/i)
    expect(await counts()).toMatchObject({ organizations: 1, keys: 0 })
  })

  it("acts only within one of several organizations", async () => {
    await addOrg("org-a")
    await addOrg("org-b")
    const a = await createApiKey(temp.db, { ...defaults, org: "org-a" })
    const b = await createApiKey(temp.db, { ...defaults, org: "org-b" })

    await expect(createApiKey(temp.db, defaults)).rejects.toThrow(/--org/)
    await expect(listApiKeys(temp.db)).rejects.toThrow(/--org/)
    await expect(revokeApiKey(temp.db, { id: a.id })).rejects.toThrow(/--org/)

    expect(await listApiKeys(temp.db, { org: "org-a" })).toEqual([
      {
        id: a.id,
        project: "default",
        environment: "development",
        name: "default",
        prefix: a.key.slice(0, 12),
        revokedAt: null,
      },
    ])

    await expect(
      revokeApiKey(temp.db, { id: b.id, org: "org-a" }),
    ).rejects.toThrow(/no active key/i)
    expect(await find(temp.db, b.key)).toBeDefined()

    await revokeApiKey(temp.db, { id: b.id, org: "org-b" })
    expect(await find(temp.db, b.key)).toBeUndefined()
    expect(await find(temp.db, a.key)).toBeDefined()
  })

  it("rolls the key change back when the audit row cannot be written", async () => {
    const { id, key } = await createApiKey(temp.db, defaults)
    const before = await counts()
    await sql`
      alter table audit_log
        add constraint refuse_all check (action = 'none') not valid
    `.execute(temp.db)

    await expect(
      createApiKey(temp.db, { ...defaults, project: "other" }),
    ).rejects.toThrow(/refuse_all/)
    await expect(revokeApiKey(temp.db, { id })).rejects.toThrow(/refuse_all/)
    expect(await counts()).toEqual(before)
    expect(await find(temp.db, key)).toBeDefined()
  })

  describe("command line", () => {
    const run = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./keys-cli.ts", import.meta.url)),
          ...args,
        ],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: { ...process.env, DATABASE_URL: temp.url },
        },
      )

    it("creates, lists and revokes a key", async () => {
      const created = await run("create", "--project", "web")
      const key = created.stdout.trim()
      expect(key).toMatch(/^bls_[A-Za-z0-9_-]{43}$/)
      expect(created.stderr).not.toContain(key)
      expect(await find(temp.db, key)).toMatchObject({
        environment: "development",
      })

      const [listed] = await listApiKeys(temp.db)
      const { stdout } = await run("list", "--org", "default")
      for (const text of [listed?.id, "web", "development", key.slice(0, 12)]) {
        expect(stdout).toContain(text)
      }
      expect(stdout).not.toContain(key)

      await run("revoke", listed?.id ?? "")
      expect(await find(temp.db, key)).toBeUndefined()
    }, 30_000)

    it("fails on wrong usage", async () => {
      await expect(run()).rejects.toThrow(/Usage/)
      await expect(run("revoke")).rejects.toThrow(/Usage/)
      await expect(run("list", "--project", "web")).rejects.toThrow(/project/)
      await expect(run("revoke", randomUUID())).rejects.toThrow(/organization/)
    }, 30_000)
  })
})
