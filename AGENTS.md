# Baliset

Open-source, privacy-first behavioral product analytics. Apache 2.0.
Read docs/charter.md, docs/handoff.md and docs/adr/ before changing architecture.

## Stack

TypeScript monorepo (pnpm + Nx; Nx Cloud caching is optional, builds must work without it). NestJS (Fastify) API, separate lean
ingest service, React SPA with the TanStack suite (no TanStack Start). Postgres (system data) and
ClickHouse (events), both behind abstractions.

## Rules

- Decided items in docs/handoff.md are fixed; ask before changing them.
- Record decisions as ADRs in docs/adr/.
- No AGPL/SSPL/commercial-only dependencies. Check licenses before adding deps.
- Out of scope: session replay, feature flags, A/B testing, billing.
- Auth, SSO, SCIM, RBAC are first-party plugins using the public plugin contract.
- Abstraction boundary for analytics storage is the report spec, not raw SQL.
- Do not resolve open questions silently; recommend and ask.
- Style: Prettier (no semicolons, 2 spaces, trailing commas), ESLint, Vitest.

## Commands

- tasks: `mise tasks` (e.g. `mise run test:api`, `test:api:e2e`, `lint:fix`, `check`); pnpm and node pinned in mise.toml
- test: `mise run test` (Vitest)
- lint: `mise run lint` · format: `mise run format` · types: `mise run typecheck`
- all checks: `mise run check` · licenses: `mise run license`
- dev / migrate: not yet scaffolded

## Scripts

All scripts live in mise.toml. Never add `scripts` to any package.json. Per-project targets (lint, format, typecheck, test, test:e2e) are defined in nx.json and run through Nx; mise tasks call `pnpm exec nx ...`.
