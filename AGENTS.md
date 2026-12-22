# Baliset

Open-source, privacy-first behavioral product analytics. Apache 2.0.
Read docs/adr/ before changing architecture.

## Stack

TypeScript monorepo (pnpm + Nx; Nx Cloud caching is optional, builds must work without it). NestJS (Fastify) API, separate lean
ingest service, React SPA with the TanStack suite (no TanStack Start). Postgres (system data) and
ClickHouse (events), both behind abstractions.
UI: React Aria Components wrapped in our own components (packages/ui), plain CSS with design tokens
(tokens.css) and CSS Modules. No Tailwind, no styled component kit. Visual direction (Slate palette, Soft
intensity, light and dark) comes from the maintainer's design hand-off, which lives outside this repository.
Work is tracked in GitHub issues; follow epic and milestone order.

## Rules

- Decided architecture items (stack, storage, plugin model, UI approach) are fixed; ask before changing them.
- Record decisions as ADRs in docs/adr/. ADRs are self-contained: they reference only other ADRs, never issues or stories.
- No AGPL/SSPL/commercial-only dependencies. Check licenses before adding deps.
- Out of scope: session replay, feature flags, A/B testing, billing.
- Auth, SSO, SCIM, RBAC are first-party plugins using the public plugin contract.
- Abstraction boundary for analytics storage is the report spec, not raw SQL.
- Do not resolve open questions silently; recommend and ask.
- UI: logical CSS properties only (RTL), every string through i18n, every screen has loading/empty/error states,
  charts never rely on colour alone and always offer a data table.
- Style: Prettier (no semicolons, 2 spaces, trailing commas), ESLint, Vitest.

## Agent skills

- Skills live in `.agents/skills` (what `npx skills add -a codex` writes); `.claude/skills` is a symlink to it. Pins are in `skills-lock.json`.
- Policy and the list of installed skills: ADR-0007. Official skills first. A community skill needs its `SKILL.md` read first and the reason recorded in the pull request.
- When adding a library, check for an official agent skill and record the result in the pull request.
- Skills are excluded from Prettier and ESLint; review any file an installer edits.
- The Zod skill is pruned of its Zod 3 files and CI harness (Zod 4 only); `computedHash` in `skills-lock.json` was recomputed after pruning, and those paths are git-ignored, so a `skills update` that restores them on disk does not re-add them to git.

## Commands

- tasks: `mise tasks` (e.g. `mise run test:api`, `test:api:e2e`, `lint:fix`, `check`); pnpm and node pinned in mise.toml
- test: `mise run test` (Vitest)
- lint: `mise run lint` · format: `mise run format` · types: `mise run typecheck`
- all checks: `mise run check` · licenses: `mise run license`
- dev: `mise run dev:ingest` (ingest only; no dev task for the API and web yet) · migrate: `mise run db:migrate`

## Scripts

All scripts live in mise.toml. Never add `scripts` to any package.json. Per-project targets (lint, format, typecheck, test, test:e2e) are defined in nx.json and run through Nx; mise tasks call `pnpm exec nx ...`.
