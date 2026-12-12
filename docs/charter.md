---
title: Baliset - Project Charter
status: draft
created: 2026-12-10
tags: [baliset, charter, open-source, analytics]
---

# Baliset: Project Charter

> Working tagline (not final): _Open-source product analytics you own._

Companion documents: [the Claude Code handoff](handoff.md), [the design hand-off](design/handoff.md), [the project plan](plan.md)

## 1. Summary

Baliset is an open-source, privacy-first **behavioral product analytics platform** in the class of Amplitude, PostHog and Mixpanel. It is built around **deliberate instrumentation** (events defined in a tracking plan, sent through typed SDKs) instead of autocapture. Everything the incumbents hold back for enterprise tiers, including self-hosting, SSO, SAML, OIDC, OAuth2, SCIM and RBAC, ships in the open-source project from day one.

License: **Apache 2.0**.

## 2. Why this exists

- **Immediate need.** My company runs Google Analytics and FullStory. Neither gives proper instrumented behavioral analytics for a web and mobile product. Baliset should be usable internally first.
- **Autocapture makes a mess.** GA-style automatic collection produces confusing data that no one trusts. Explicit events with a schema produce data people can reason about.
- **Web analytics tools are the wrong shape.** Matomo, Plausible, Umami and similar tools are built around pageviews and sessions. They are not built around instrumentation or mobile products.
- **The enterprise gap.** As far as I could find in December 2026 (from public docs and pricing pages, not source audits), no open-core behavioral analytics product ships SAML and SCIM free:
  - PostHog lists SAML SSO under its Enterprise tier. Its open-source build is positioned for hobbyists.
  - Matomo sells SAML as a paid marketplace plugin.
  - Countly puts SSO in its Enterprise edition.
  - Plausible CE excludes SSO. Rybbit and Umami have no native SAML or OIDC.
  - Re-verify before making any public claim.

## 3. Thesis

1. Product analytics is only as good as the events behind it. Make events **explicit, named, versioned and typed**.
2. **Mobile is first-class**, not an afterthought of a web tracker.
3. Enterprises need ownership of their data and standard identity integration. Those must be features of the project, not products sold on top of it.
4. A focused product (events and robust reporting) can beat an everything-platform for teams that already have other tools for replay, flags and experiments.

## 4. Principles

- **Privacy first.** Data stays where the operator puts it. Collect only what the tracking plan says.
- **No paywalled features.** There is no feature held back for a paid tier.
- **Explicit over implicit.** The tracking plan is the contract.
- **Extensible by design.** Authentication and storage are plugin points. First-party plugins use the same interfaces third parties will.
- **Easy to self-host.** Fewest moving parts that still scale. A small team should be able to run it with one Compose file.

## 5. Scope

### In scope (target: behavioral parity with the analytics core of Amplitude, PostHog and Mixpanel)

- Event ingestion with batching, validation against the tracking plan, and idempotent writes
- Identity: anonymous to known users, merges, user properties, groups or accounts
- Tracking plan management (events, properties, types, versions) and schema validation
- Reports: segmentation and event trends, funnels, retention, cohorts, user paths, user profile and event stream lookup
- Dashboards, saved reports, sharing
- Organizations, projects, roles and permissions
- Auth: username and password by default; SSO (SAML and OIDC), OAuth2, SCIM and RBAC as first-party plugins
- SDKs: web (TypeScript), iOS (Swift), Android (Kotlin), with typed event helpers generated from the tracking plan

### Out of scope (for now)

- Session replay (other products do it better)
- Feature flags and A/B testing
- Hosted cloud offering and pricing (deferred)

### Open (to decide, not assumed)

- Optional autocapture later, or never
- Warehouse export and sync
- Non-auth plugins (sources, destinations)
- Alerts and anomaly detection

## 6. Decisions made

| Area            | Decision                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name            | Baliset                                                                                                                                                                                                                            |
| License         | Apache 2.0                                                                                                                                                                                                                         |
| Analytics store | ClickHouse by default, pluggable                                                                                                                                                                                                   |
| System store    | Postgres by default, pluggable                                                                                                                                                                                                     |
| Language        | TypeScript throughout                                                                                                                                                                                                              |
| Monorepo        | pnpm workspaces with Nx, using Nx module boundaries to keep plugins limited to the public plugin contract. Nx Cloud for CI caching, optional for contributors                                                                      |
| API             | NestJS with the Fastify adapter                                                                                                                                                                                                    |
| Ingestion       | Separate lean service (Fastify or Hono) in the same monorepo                                                                                                                                                                       |
| Frontend        | React with the TanStack suite (Router, Query, Table, Form, Virtual, Charts, Devtools), built as a static SPA. Changed from SvelteKit on 2026-12-10. TanStack Start is not used, because the NestJS API already provides the server |
| UI primitives   | React Aria Components (headless), wrapped in Baliset's own component set. Decided 2026-12-11. No styled component kit                                                                                                              |
| Styling         | Plain CSS with design tokens as custom properties (`tokens.css`), scoped per component with CSS Modules. No Tailwind or CSS-in-JS runtime. Decided 2026-12-11                                                                      |
| Visual design   | "Slate" palette, "Soft" neobrutalist intensity: flat hairline cards, key-cap buttons, light and dark modes. See [the design hand-off](design/handoff.md). Decided 2026-12-11                                                       |
| Charts          | TanStack Charts as the primary layer, gated by a spike (funnel, retention heatmap, paths, high-volume time series). D3 modules for visuals the grammar cannot express; ECharts is the fallback                                     |
| Postgres access | Kysely (query builder and migrations), Postgres only. ClickHouse uses the official client and its own migration tooling                                                                                                            |
| i18n            | Paraglide JS (leaning; confirm after a short spike)                                                                                                                                                                                |
| Auth            | Plugin architecture; password login default; SSO, OAuth2, SCIM, RBAC as first-party plugins from day one                                                                                                                           |
| Business model  | Deferred. Possibly flat pricing and managed hosting later                                                                                                                                                                          |
| Session replay  | Excluded                                                                                                                                                                                                                           |

Keep the UI thin, with logic in the typed report spec and the API.

## 7. Architecture overview

```mermaid
flowchart LR
  SDK[SDKs: web, iOS, Android] -->|batched HTTPS| ING[Ingest service]
  ING -->|validate vs tracking plan| BUF[Buffer / async insert]
  BUF --> CH[(ClickHouse)]
  API[API: NestJS] --> PG[(Postgres)]
  API -->|compiled report spec| CH
  UI[React SPA - TanStack] --> API
  API --- PLUG[Plugins: auth, SSO, SCIM, RBAC]
  ING -.reads plan.-> PG
```

- **Ingest** is the hot path and stays outside the main Nest app so it can be scaled, or rewritten in another language, without touching the rest. Its contract is plain HTTP plus the event schema.
- **Report spec** is the product's core abstraction: funnels, retention, segmentation and paths are expressed as typed JSON and compiled to SQL. "Pluggable backend" means pluggable at this layer, with ClickHouse as the reference implementation.
- **Plugin contract** covers manifest, lifecycle hooks and an auth-provider interface. Plugins run in-process and are installed by admins. There is no sandbox.

## 8. Risks

| Risk                                                                              | Mitigation                                                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| No business model while all features are free                                     | Defer deliberately; the first customer is my own company. Decide before any external launch |
| Query layer is the hardest part to get right (funnels, retention, paths at scale) | Build the report spec and ClickHouse reference queries early; benchmark with synthetic data |
| Identity resolution is subtle and hard to retrofit                                | Design the model before ingest ships; write ADRs                                            |
| "Pluggable backend" over-abstracts                                                | Abstract at the report spec, not at SQL                                                     |
| SSO and SCIM are large surface areas                                              | They are first-party plugins with the same contract; ship OIDC before SAML                  |
| Maintainer bandwidth                                                              | Keep scope tight; keep session replay and flags out                                         |
| Name conflicts                                                                    | Check the USPTO, GitHub org, npm scope and domain before public announcement                |

## 9. Proposed phases (rough order, not dates)

0. **Foundations:** monorepo, CI, license headers, ADR process, tracking plan and event envelope schema
1. **Ingest and store:** ingest service, ClickHouse tables, idempotency, local dev stack
2. **Identity and query core:** identity model, report spec, funnel and retention queries
3. **Reporting UI:** dashboards, explore, funnels, retention, paths
4. **Auth plugins:** plugin contract, then password, OIDC, RBAC, OAuth2, SAML, SCIM
5. **SDKs:** web, then Swift and Kotlin, with generated typed helpers
6. **Dogfood:** run it at my company alongside GA, then replace the analytics use of GA

## 10. Open questions

- Tracking plan enforcement: reject unknown events, warn, or quarantine? Configurable per project? (The UI prototype assumes a per-event mode: reject, warn or quarantine.)
- Event schema versioning and how old events relate to new plan versions
- Identity model: merge semantics, anonymous-to-known, account-level groups
- Multi-tenancy model: organizations, projects, environments
- Buffer and queue default: ClickHouse async inserts only, or an optional queue (Redpanda, NATS)?
- Data retention and TTL controls, IP handling, consent and PII controls
- SDK offline queue and delivery semantics on mobile
- Mobile SDK order and whether React Native and Flutter wrappers are v1
- Whether an embedded or low-footprint mode (for example DuckDB) is worth supporting for small installs
- Contribution policy: DCO or CLA
- TanStack Charts is young. Does it cover funnels, retention heatmaps and path diagrams, and does it hold up at high point counts? Spike before committing the reporting UI
- i18n: translation workflow for contributors (Paraglide's editor tooling versus standard formats that Weblate or Crowdin consume), locale routing in the SPA, and number, date and plural formatting for analytics values
- React Aria Components: confirm the exact component APIs for command palette, toast and segmented control against current docs, and decide whether its Table is needed beyond TanStack Table (record in an ADR)
- CSS Modules per component versus one `@layer`-ordered stylesheet: pick one and record it in an ADR
- iOS SDK distribution: Swift Package Manager expects the package at a repository root, so the Swift SDK likely needs its own repo (or a mirror)
- Nx Cloud: confirm free-tier limits and decide whether CI depends on it. Builds must work without it so contributors are never required to use a third-party service
- Replacing FullStory is out of scope, since replay is excluded. Decide what the company does about that.

## 11. Next steps

1. Final name checks: USPTO, GitHub org, npm scope and domain
2. Hand off to Claude Code for repo setup and schema design (see [the Claude Code handoff](handoff.md))
3. UI design: Stage 2 prototype is done (Slate, Soft; all core screens, light and dark). Hand-off is in [the design hand-off](design/handoff.md). Remaining UI work is the port to React Aria Components and plain CSS, plus the TanStack Charts spike
4. Work through the backlog in the order set out in [the project plan](plan.md)
