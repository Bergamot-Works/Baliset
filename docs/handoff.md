---
title: Baliset - Claude Code Handoff
status: draft
created: 2026-12-10
tags: [baliset, handoff, claude-code]
---

# Baliset: Claude Code Handoff

Read [the charter](charter.md) first. For anything visual, also read [the design hand-off](design/handoff.md). For the order of work and the ticket list, read [the project plan](plan.md). This document tells Claude Code what is decided, what is proposed, and what to do first.

## 1. How to work on this project

- **Decided items are fixed.** Do not change them without asking. They are listed in section 2.
- **Proposed items are starting points.** Challenge them. If you disagree, write an ADR with the alternatives and trade-offs, then ask.
- **Record decisions as ADRs** in `docs/adr/NNNN-title.md` (context, decision, alternatives, consequences).
- **Open questions** (charter section 10) must not be resolved silently. Raise them, give a recommendation with reasoning, and wait for an answer.
- Keep scope tight. Do not add session replay, feature flags, experiments or a hosted-cloud billing layer.
- Prefer small, reviewable commits and write tests with the code.

## 2. Decided

| Area              | Decision                                                                                                                                                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name              | Baliset                                                                                                                                                                                                                                                                                  |
| License           | Apache 2.0. Every dependency must be compatible. No AGPL, SSPL or commercial-only dependencies in the core                                                                                                                                                                               |
| Language          | TypeScript everywhere                                                                                                                                                                                                                                                                    |
| Monorepo          | pnpm workspaces with Nx. Nx Cloud for CI remote caching, optional locally. Builds, tests and CI must also work without it                                                                                                                                                                |
| Analytics store   | ClickHouse default, behind an abstraction                                                                                                                                                                                                                                                |
| System store      | Postgres default, behind an abstraction                                                                                                                                                                                                                                                  |
| API               | NestJS with the Fastify adapter                                                                                                                                                                                                                                                          |
| Ingestion         | Separate lean service (Fastify or Hono) in the same monorepo, not routed through the full Nest pipeline                                                                                                                                                                                  |
| Frontend          | React with the TanStack suite (Router, Query, Table, Form, Virtual, Charts, Devtools), static SPA. TanStack Start is not used: the NestJS API already provides the server                                                                                                                |
| UI primitives     | React Aria Components (headless), wrapped in our own component set. Screens import our components, never React Aria directly. No styled component kit (no MUI, Mantine, shadcn, RetroUI)                                                                                                 |
| Styling           | Plain CSS. Design tokens as custom properties in one `tokens.css`; per-component CSS Modules (or one `@layer`-ordered stylesheet, your call via ADR). State styling from React Aria data attributes. Logical properties only (RTL). No Tailwind, no CSS-in-JS runtime. Fonts self-hosted |
| Visual design     | Slate palette, Soft intensity, light and dark. Tokens, components, screens and the prototype are in [the design hand-off](design/handoff.md). Do not restyle without asking                                                                                                              |
| Charts            | TanStack Charts as the primary layer, gated by a spike (see section 4). D3 modules for what the grammar cannot express; ECharts as fallback. No Highcharts or commercial grid components                                                                                                 |
| Postgres access   | Kysely (query builder and its built-in migrator). Postgres only                                                                                                                                                                                                                          |
| ClickHouse access | Official `@clickhouse/client` with hand-written SQL generated by the report-spec compiler. Separate migration tooling. Do not force Kysely onto ClickHouse                                                                                                                               |
| i18n              | Paraglide JS (leaning; confirm with a short spike)                                                                                                                                                                                                                                       |
| Auth              | Plugin architecture; username and password default; SSO (SAML, OIDC), OAuth2, SCIM and RBAC are first-party plugins using the same public contract as third-party plugins                                                                                                                |
| Excluded          | Session replay, feature flags, A/B testing                                                                                                                                                                                                                                               |
| Business model    | Deferred. Do not build billing or licensing code                                                                                                                                                                                                                                         |

## 3. Proposed (challenge these)

**Monorepo layout** (the tool, Nx, is decided; the layout below is a proposal). Use Nx project tags and `@nx/enforce-module-boundaries` so plugins may import only `plugin-sdk` and shared schema packages, never core app internals. Apps must not import each other.

```
baliset/
  apps/
    api/            NestJS (Fastify)
    ingest/         lean ingest service
    web/            React SPA (TanStack Router, Query, Table, Form, Virtual, Charts)
  packages/
    schema/         event envelope + tracking plan (Zod / JSON Schema)
    report-spec/    typed report spec + SQL compilers
    plugin-sdk/     plugin contract and types
    sdk-web/        web SDK
    db/             Postgres (Kysely) + ClickHouse client + migrations
    ui/             design system: tokens.css, components wrapping React Aria, chart frame components
  plugins/
    auth-password/
    auth-oidc/
    auth-saml/
    auth-oauth2/
    scim/
    rbac/
  sdks/
    android/        Kotlin (Gradle / Maven publishing works from a subfolder)
  docs/
    adr/
  deploy/
    compose/        single-file local and self-host stack
```

**iOS SDK location.** Swift Package Manager expects the package at a repository root, so the Swift SDK should live in its own repo (or a mirrored one), not under `sdks/`. Propose a repo and release strategy in an ADR before starting it.

**Nx Cloud.** Use it for CI remote caching only. Never make it a requirement: `nx.json` must work with caching disabled, and CONTRIBUTING must say so. Nx Cloud is a third-party hosted service, so keep it limited to build and test artifacts (no event data, no secrets in cached outputs). Confirm current free-tier limits before relying on it.

**Data access.** Kysely for Postgres, using its built-in migrator, with generated table types. Official `@clickhouse/client` for ClickHouse, with its own versioned migrations. Kysely's core dialects do not include ClickHouse, and a community dialect exists but is small and lightly maintained, so keep ClickHouse out of Kysely.

**TanStack usage.** Use a TanStack library where one has a clear job: Router (typed routes and URL state, which suits shareable report URLs), Query (server state), Table, Form, Virtual (long event streams and tables), Charts, Devtools. Evaluate Pacer (debounce and throttle in the query builder) and Hotkeys on a case-by-case basis, and pin versions for any alpha or beta package. Skip Start (the NestJS API is the server), DB (client-side reactive database, no need yet) and AI. Write an ADR if you want to add any of them.

**Design system package (`packages/ui`).** Port the prototype's look, not its code. The prototype (single-file React with hand-built primitives) is the visual and behavioral reference; its `#/system` page is a living style guide. Suggested order: `tokens.css` and base styles; Button, TextField, Select, Tabs, Menu, Dialog on React Aria Components; then Card, Tag, Chip, Table styles, Gate and empty/error states; then the chart frame components behind the swap contract in the design hand-off (section 4). Every component needs light and dark, RTL (logical properties), visible focus, keyboard operation, and loading, empty and error states. Check React Aria component names and props against its current docs rather than trusting the mapping table, which is from memory.

**i18n.** Paraglide JS with locale routing through TanStack Router. Spike it first: confirm translators can work in a format their tools accept, and that plurals and number and date formatting work for analytics values. Pass the active locale to React Aria's I18nProvider so its keyboard, direction and date handling follow it.

**Event envelope (starting fields).** Treat this as the first thing to design carefully.

- `event_id`: UUIDv7, used for idempotent writes and dedupe
- `project_id`
- `event_name`
- `timestamp` (client) and `received_at` (server)
- `distinct_id` and `anonymous_id`
- `session_id` (optional)
- `properties` (typed per tracking plan)
- `user_properties` and group or account ids
- `context`: sdk name and version, platform, app version, OS, locale
- `plan_version`: the tracking plan version the event was validated against

**ClickHouse starting hypothesis.** MergeTree events table partitioned by month, ordered roughly by `(project_id, toDate(timestamp), event_name, distinct_id)`. Treat this as untested. Benchmark funnel and retention queries on synthetic data before committing, and write down the result in an ADR.

**Ingest path.** HTTP batch endpoint, validate against the cached tracking plan, then ClickHouse async inserts. Keep a queue (Redpanda, NATS) as an optional pluggable stage, not a default dependency.

**Report spec.** Funnels, retention, segmentation and paths expressed as typed JSON, compiled to ClickHouse SQL. The abstraction boundary is the spec, not SQL.

**Plugin contract.** Manifest, lifecycle hooks, and an auth-provider interface. Plugins are loaded by dynamic import at boot and run in-process. Admin-installed, no sandbox.

**Auth libraries.** `openid-client` for OIDC and `@node-saml/node-saml` or `samlify` for SAML. SCIM 2.0 will likely be hand-written. Ship OIDC before SAML.

**SDKs.** Typed `track()` helpers generated from the tracking plan so a misnamed event fails at compile time. Web first, then Swift and Kotlin. Native SDKs need an offline queue, batching and retry with idempotent `event_id`.

## 4. First Claude Code session: foundations and schema design

Goal: a working skeleton and the core schemas, with decisions documented. Do these in order and stop for review after step 4.

1. **Scaffold the monorepo** with Nx and the layout above (empty packages are fine), project tags and module-boundary lint rules, TypeScript config, lint, format, test runner, CI (Nx Cloud caching optional), `LICENSE` (Apache 2.0), `NOTICE`, and a dependency license check that fails on incompatible licenses.
2. **Local dev stack:** a Compose file with Postgres and ClickHouse, plus a script to run migrations.
3. **`packages/schema`:** design the event envelope and the tracking plan schema (events, properties, types, required or optional, versioning). Export Zod schemas and JSON Schema. Write ADR 0001 (event envelope) and ADR 0002 (tracking plan model and enforcement modes: reject, warn, quarantine).
4. **Database schemas:**
   - Postgres: organizations, projects, users, memberships, roles and permissions, tracking plans and versions, API keys, plugin configuration
   - ClickHouse: events table, user and identity tables, and what is needed for merges
   - Write ADR 0003 (multi-tenancy and identity model) with options and a recommendation.
5. **Stop and present** the ADRs and schemas for review before building ingest.

Later sessions: ingest service, then the report spec with funnel and retention queries, then the plugin contract and password auth, then the web app shell (port the design system from the prototype, see section 3).

**Spikes before committing the reporting UI** (each is a short, throwaway branch with a written result):

- TanStack Charts: build a funnel with drop-off annotations, a retention heatmap, a path (Sankey-style) diagram and a time series with about 100k points. Record what the grammar cannot express and whether D3 or ECharts fills the gap.
- Paraglide: locale routing in the SPA, plural and number formatting, and the translator workflow.
- React Aria Components: build Button, Select, Tabs and Dialog styled with the tokens and plain CSS, in light, dark and RTL, and confirm the data-attribute styling approach and the CSS Modules versus `@layer` choice. Record the result in an ADR.

## 5. Definition of done (for any task)

- Tests written and passing
- Types strict, no `any` without a comment explaining why
- New dependency checked for license compatibility
- Decision-worthy choices recorded in an ADR
- Docs updated where behavior changed

## 6. Suggested `CLAUDE.md` for the repo

```markdown
# Baliset

Open-source, privacy-first behavioral product analytics. Apache 2.0.
Read docs/charter.md and docs/adr/ before changing architecture.

## Stack

TypeScript monorepo (pnpm + Nx; Nx Cloud caching is optional, builds must work without it). NestJS (Fastify) API, separate lean
ingest service, React SPA with the TanStack suite (no TanStack Start). Postgres (system data) and
ClickHouse (events), both behind abstractions.
UI: React Aria Components wrapped in our own components (packages/ui), plain CSS with design tokens
(tokens.css) and CSS Modules. No Tailwind, no styled component kit. Visual design is in docs/design/handoff.md.

## Rules

- Decided items in docs/charter.md are fixed; ask before changing them.
- Record decisions as ADRs in docs/adr/.
- No AGPL/SSPL/commercial-only dependencies. Check licenses before adding deps.
- Out of scope: session replay, feature flags, A/B testing, billing.
- Auth, SSO, SCIM, RBAC are first-party plugins using the public plugin contract.
- Abstraction boundary for analytics storage is the report spec, not raw SQL.
- Do not resolve open questions silently; recommend and ask.
- UI: logical CSS properties only (RTL), every string through i18n, every screen has loading/empty/error states,
  charts never rely on colour alone and always offer a data table.

## Commands

(fill in once scaffolded: install, dev, test, lint, migrate)
```

## 7. Context for decisions you will face

- The first user is my own company, which currently uses GA and FullStory. The goal is to replace GA for product analytics. Session replay stays out of scope.
- Mobile is a priority. I am a mobile developer, so SDK design is where I will want to review closely.
- The pitch is that nothing is paywalled. Do not introduce a design that implies feature tiers, license keys or an enterprise directory.
- Simplicity of self-hosting matters. Question any new required service.
