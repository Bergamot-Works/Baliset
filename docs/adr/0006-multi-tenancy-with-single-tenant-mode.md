# 0006. Multi-tenancy with a single-tenant deployment mode

Status: accepted · Date: 2026-12-13

## Context

ADR-0003 chose Instance > Project > Environment with no Organization entity, on the grounds that one company runs one instance. That decision also stated that an Organization layer could be added above Project later without touching event storage, because events are keyed by `project_id`.

The product is now to be built multi-tenant first, with single-tenant self-hosting as a deployment mode of the same code. Doing the tenancy work before the system-data schema exists is cheaper than adding it after ingest, the auth plugins and the UI depend on that schema.

## Decision

This ADR supersedes the Tenancy section of ADR-0003. The Identity, Groups, Threat note and Erasure sections of ADR-0003 stand.

### Hierarchy

**Organization > Project > Environment.**

- **Organization** is the tenant. It owns projects, memberships, plugin configuration (including SSO) and its audit log.
- **Project** and **Environment** keep the semantics in ADR-0003: a project is the unit of event, tracking plan and identity isolation; an API key belongs to one project and one environment; ingest stamps `project_id` and `environment` from the key.
- Event storage is unchanged and stays keyed by `(project_id, ...)`. An event never carries an organization id; the organization is derived from the project.

### Isolation level

Isolation is **logical**: every system-data table that is tenant-scoped carries `organization_id`, and all access goes through a data-access layer that requires an organization scope. Tests assert that no query returns another organization's rows.

Postgres row-level security is a second enforcement layer and is adopted if its cost is acceptable. The schema is designed so it can be enabled without reshaping tables: every tenant-scoped table has `organization_id`, and indexes on those tables lead with it. Before RLS is enabled, a benchmark measures query latency with and without the policies, including the per-transaction context setting and its effect on connection pooling. Per-organization resource limits are not part of this decision. Access control on event data stays in the report-spec layer, keyed by `project_id`, because ClickHouse has no equivalent in use.

### Single-tenant mode

A deployment setting selects single-tenant mode. In that mode the instance bootstraps exactly one default organization, rejects creating another, and hides organization creation and switching in the UI. The default organization can be renamed, and its id is generated once at bootstrap and never changes. The schema, API and code paths are identical in both modes.

### Users and plugins

- Users are global to the instance. A membership links a user to an organization and carries the role. A user may belong to several organizations; single-tenant mode has one.
- API keys are namespaced by organization: a key belongs to a project and therefore to one organization, and listing, rotation and revocation happen within that organization. The key value itself is globally unique, so ingest resolves project and environment from the key alone.
- Roles and permissions are scoped to an organization. A membership may be narrowed to specific projects.
- Plugin configuration is scoped to an organization, so SSO and SCIM settings are per tenant.

## Alternatives

- **Keep ADR-0003 and add the organization layer later:** viable, as ADR-0003 noted, but every system table and the auth plugin contract would be reshaped after other work depends on them.
- **Hard isolation from the start (row-level security, per-organization limits):** rejected for now. It is a large scope with no stated requirement; logical scoping keeps the table shapes compatible with adding it.
- **Separate instance per tenant, no multi-tenancy in code:** rejected. It leaves hosted operation without a shared control plane and gives single-tenant no advantage the mode flag does not already give.
- **Organization id stamped on every event:** rejected. It duplicates what `project_id` already determines and would widen the event sort key.

## Consequences

- The system-data schema gains an `organizations` table, and projects, memberships, plugin configuration and audit entries are organization-scoped.
- Memberships and roles are organization-level, which the auth plugin contract must reflect.
- The management API and UI need organization context. Single-tenant mode hides it.
- Cross-organization data leaks become a class of bug that needs explicit tests.
- ADR-0003's Consequences line "The system-data schema has no organizations table" no longer applies.

## Open questions

- The result of the row-level security benchmark, and the threshold at which it is enabled.
- The key format that makes the owning organization recognisable in the management UI without exposing it to clients.
