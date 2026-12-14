# Database migrations

Postgres holds system data. Its schema is changed only through migrations in `packages/db/src/migrations`.

## Rules

- Files are numbered `NNNN-name.ts` and registered in `migrations/index.ts`. Never edit or renumber a migration that has shipped; add a new one.
- Migrations are forward-only in production. `down` exists for development and CI, and the CLI refuses `down` and `reset` when `NODE_ENV=production`.
- Every tenant-scoped table carries `organization_id`, and child rows reference their parent through a composite foreign key that includes `organization_id`. Indexes lead with `organization_id` (ADR-0006).
- Append-only tables (`audit_log`, `tracking_plan_versions`) reject direct UPDATE, DELETE and TRUNCATE through triggers, and go only with their parent. Also revoke TRUNCATE from application database roles.
- Restricted memberships are explicit: `memberships.all_projects` is false and grants live in `membership_projects`; no grants then means no access.
- Use raw SQL through `sql` in migrations. Do not import the generated types there; they describe the latest schema, not the schema at that migration.

## Workflow

1. Add the migration and register it.
2. Run `mise run db:types` to apply it locally and regenerate `packages/db/src/types.generated.ts`. Commit the result.
3. Run `mise run test` with `DATABASE_URL` set. The tests create a throwaway database, run up, down and up again, and check tenant isolation and immutability.

CI runs a Postgres service container and `mise run db:types:check`, which fails when the committed types are stale.

## Commands

- `mise run db:migrate:postgres` applies pending migrations; `mise run db:migrate:status` lists them.
