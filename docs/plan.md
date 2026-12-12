---
title: Baliset - Project Plan
status: draft
created: 2026-12-12
tags: [baliset, plan, claude-code]
---

# Baliset: Project Plan

Companion to [the charter](charter.md), [the Claude Code handoff](handoff.md) and [the design hand-off](design/handoff.md). This is the order of work for Claude Code. Tickets are GitHub issues in this repository; `#N` means issue N. Status is as of 2026-12-12.

## 1. How to use this plan

1. **Pick the next ticket from the lowest-numbered wave that has an unblocked, open ticket.** Within a wave, go top to bottom, unless the table says two items can run in parallel.
2. **Check blockers first.** A ticket is blocked if anything in its "Needs" column is still open. A ticket that needs a decision or an accepted ADR is blocked until that is accepted, not until it is written.
3. **One ticket, one branch, one pull request.** Branch `NN-short-title`; PR body says `Closes #NN`. Set the label `status:in-progress` when starting and `status:in-review` when the PR opens.
4. **Definition of done** is section 5 of the handoff: tests, strict types, license check on new dependencies, an ADR for any decision-worthy choice, docs updated.
5. **Stop at the gates** (section 4). A gate means: finish the listed tickets, post a short summary on the epic, and wait for the maintainer's review before starting the next wave.
6. **Human items** (marked MAINTAINER) need the maintainer. Do the preparation, comment on the ticket with options and a recommendation, and move on to the next unblocked ticket. Do not decide them silently.
7. **If the plan and a ticket disagree, say so** in a comment on the ticket and ask. Do not resolve open questions silently (handoff section 1).
8. **Stories not written yet** (epics #3, #6, #7 and parts of #4 and #5) are written by you when their wave starts: propose the list, post it on the epic, wait for a yes, then create the issues as sub-issues with the same labels, milestone, issue type (Task) and body format (Context, Acceptance criteria, Notes) as the existing ones. Keep business-model and competitor details out of public issues.

## 2. Done so far

- #8 monorepo scaffold, #9 policy and community files, #10 CI, #11 dependency license check, #12 module boundaries with Nx tags. #31, #32 and #33 are closed duplicates.

## 3. Waves

### Wave 0: finish Foundations (milestone Phase 0, epic #1)

Three tracks. A is the critical path and B and C can run in parallel with it.

**Track A: data contract (critical path)**

| Order | Ticket | Title                                                | Needs         | Notes                                                                                                                                                                |
| ----- | ------ | ---------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1    | #13    | Local development stack with Postgres and ClickHouse | none          | First, because schema stories run migrations in CI against it                                                                                                        |
| A2    | #14    | Event envelope and tracking plan schema              | none          | Writes ADR-0001 and ADR-0002. Must also state how per-event enforcement mode, version history and violation counts are represented (the tracking plan UI needs them) |
| A3    | #15    | ADR: tenancy and identity model                      | none          | MAINTAINER decision. Present options and a recommendation; ADR-0003 must be accepted before A4 and A5                                                                |
| A4    | #16    | Postgres schema and Kysely migrations                | #15, #13      | Include saved reports, dashboards and audit log, or explicitly defer them in an ADR note                                                                             |
| A5    | #17    | ClickHouse tables and migration tooling              | #14, #15, #13 | MAINTAINER decision on migration tooling (label `needs-decision`). Benchmarks funnel and retention queries on synthetic data against the proposed ordering           |

A4 and A5 can run in parallel.

**Track B: design and UI foundations (independent of A)**

| Order | Ticket | Title                                                   | Needs | Notes                                                                                                                 |
| ----- | ------ | ------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------- |
| B1    | #34    | Add the design hand-off and prototype to the repository | none  | Quick. Do it first so every later UI ticket can link to `docs/design/handoff.md`                                      |
| B2    | #35    | Spike: React Aria Components with plain CSS tokens      | #34   | Timeboxed. Output is an ADR: CSS Modules vs layers, confirmed component names, whether the React Aria table is needed |
| B3    | #18    | Spike: TanStack Charts for analytics visuals            | #34   | Timeboxed. Output is a written recommendation. Must meet the chart contract in the design hand-off                    |
| B4    | #19    | Spike: Paraglide JS for internationalization            | none  | Timeboxed. Output is a written recommendation                                                                         |

B2, B3 and B4 can run in parallel.

**Track C: housekeeping (MAINTAINER, do not block on them)**

| Ticket | Title                                          | Notes                                                                                    |
| ------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| #20    | Decide contribution policy: DCO or CLA         | Prepare the comparison; Maintainer decides. Needed before the first outside contribution |
| #21    | Reserve project identifiers and check the name | Needs the maintainer's accounts. Needed before any public announcement                   |

### Wave 1: Ingest and storage (milestone Phase 1, epic #2)

Starts after **Gate 1**. The backend track and the UI design system track run in parallel from here.

| Order | Ticket | Title                                            | Needs    | Notes                                                                                |
| ----- | ------ | ------------------------------------------------ | -------- | ------------------------------------------------------------------------------------ |
| 1.1   | #22    | Ingest service skeleton                          | Gate 1   | Records the Fastify vs Hono ADR                                                      |
| 1.2   | #23    | Batch ingest endpoint and project API keys       | #22, #16 |                                                                                      |
| 1.3   | #24    | Validate events against the tracking plan        | #23, #14 | Enforcement modes from ADR-0002                                                      |
| 1.4   | #25    | Cache tracking plans and invalidate on change    | #24      |                                                                                      |
| 1.5   | #26    | ClickHouse writer with batching and backpressure | #22, #17 | Can start in parallel with 1.2 to 1.4                                                |
| 1.6   | #27    | Idempotent writes using event_id                 | #26, #14 |                                                                                      |
| 1.7   | #28    | Synthetic data generator and load test harness   | #22      | Can start early; used to benchmark 1.5 and 1.6. Also used by Wave 2 query benchmarks |
| 1.8   | #29    | Ingest observability without personal data       | #23      | Includes a guard against logging event payloads or identifiers                       |
| 1.9   | #30    | Design the optional queue stage                  | 1.7      | ADR only. Decide from benchmark results; implementation is deferred unless needed    |

### Wave 1-UI: design system (milestone Phase 3, epic #4). Parallel with Wave 1

Uses the prototype's seeded data and a mock API. No dependency on the backend.

| Order | Ticket                    | Title                                                | Needs    | Notes                                                                                                                                                                                                                   |
| ----- | ------------------------- | ---------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1    | #36                       | Design tokens, base styles and self-hosted fonts     | #35, #34 | Creates `packages/ui` with module-boundary tags. Lint rule against left and right CSS properties                                                                                                                        |
| U2    | #37                       | Form and overlay primitives on React Aria Components | #36      | Button, fields, select, tabs, menu, dialog, tooltip                                                                                                                                                                     |
| U3    | #38                       | Display components, feedback and states              | #36      | Parallel with U2                                                                                                                                                                                                        |
| U4    | #51 (infrastructure part) | Localization and right-to-left                       | #19, #36 | Wire the i18n layer, the pseudo-locale and the locale provider before any screen exists, so strings are never hard-coded. If the ticket is too large, split it: infrastructure now, the right-to-left review at the end |
| U5    | #40                       | Living style guide and UI quality checks             | #37, #38 | Automated accessibility checks in CI                                                                                                                                                                                    |
| U6    | #39                       | Chart frame components behind a swappable interface  | #18, #36 | Follows the charting spike's recommendation                                                                                                                                                                             |
| U7    | #41                       | App shell and command palette                        | #36, #37 | Use a stub for sessions until Wave 4                                                                                                                                                                                    |

Design items for the maintainer, to do with Claude in a design chat. Schedule them so they are ready before the tickets that need them:

| Ticket | Title                                                                                                                                | Needed before                                                        |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| #54    | Design follow-ups from the Stage 2 prototype (narrow layouts, loading and error review, dashboard layout editing, custom date range) | Narrow-layout part before #41 is finished; the rest before #47       |
| #53    | Design: cohort builder and sharing and permissions UI                                                                                | The build stories for cohorts and sharing, which are not written yet |

**Gate 1 (end of Wave 0).** ADR-0001, ADR-0002 and ADR-0003 are written and accepted; Postgres and ClickHouse schemas exist and migrate in CI; the three spikes have written results. Post a summary on epic #1 and wait for review. This is the "stop and present" step from the handoff, section 4.

**Gate 2 (end of Wave 1).** A batch of synthetic events posted over HTTP is validated, deduplicated and stored in ClickHouse; the load test result and the ClickHouse ordering benchmark are recorded in an ADR. Post a summary on epic #2 and wait for review.

### Wave 2: Identity and query core (milestone Phase 2, epic #3)

Starts after **Gate 2**. Stories are not written yet: when the wave starts, write them from the planned list on epic #3, post the list, and wait for a yes.

Proposed order:

1. Identity resolution per ADR-0003
2. Typed report spec (JSON) and validation, with a ClickHouse compiler skeleton
3. Segmentation and event trends compiler
4. Funnel compiler (ordered steps, conversion windows, breakdowns)
5. Retention compiler
6. User paths compiler
7. Cohort definitions and reuse in reports
8. User profile and event stream lookup
9. Query API endpoints and authorization checks
10. Query performance benchmarks and guidance (uses #28)

Items 3 to 6 can run in parallel after 2. Item 8 can start after 1.

### Wave 3: Reporting UI (milestone Phase 3, epic #4)

Starts when Wave 1-UI's U1 to U7 are done. Each screen needs its query endpoint from Wave 2; until the endpoint exists, build against the mock API and switch over when it lands.

| Order | Ticket                        | Title                                    | Needs                                                                          |
| ----- | ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| 3.1   | #46                           | Tracking plan management UI              | #14, #16, #37, #38 (no Wave 2 dependency, so it can start early)               |
| 3.2   | #42                           | Explore: segmentation and event trends   | #39, #41, segmentation endpoint                                                |
| 3.3   | #43                           | Funnel builder and funnel view           | #39, #41, funnel endpoint                                                      |
| 3.4   | #44                           | Retention view                           | #39, #41, retention endpoint                                                   |
| 3.5   | #45                           | Paths view                               | #39, #41, paths endpoint                                                       |
| 3.6   | #47                           | Dashboards and saved reports             | #16, #54, #42 to #45                                                           |
| 3.7   | #48                           | Users list and user profile              | #15, profile endpoint; reveal and audit depend on Wave 4 audit log, so stub it |
| 3.8   | #49                           | Privacy and data settings                | Retention and IP controls from Wave 6; build the read-only view first          |
| 3.9   | Cohort builder and sharing UI | Write the stories after #53 is done      | #53                                                                            |
| 3.10  | #51 (review part)             | Right-to-left and localization review    | All screens above                                                              |
| 3.11  | #52                           | Accessibility review of the reporting UI | All screens above                                                              |

3.2 to 3.5 can run in parallel.

### Wave 4: Plugin contract and authentication (milestone Phase 4, epic #5)

Can start after Gate 1 in parallel with Waves 1 to 3 if there is capacity, but ship the password plugin before replacing the session stub in the UI. Stories are not written yet.

Proposed order:

1. Plugin contract: manifest, lifecycle hooks, auth-provider interface (in `plugin-sdk`)
2. Plugin loader and configuration storage
3. Password authentication plugin (replaces the UI session stub)
4. RBAC plugin and permission model
5. Audit log for auth and admin actions
6. OIDC plugin (before SAML)
7. OAuth2 plugin for API and application access
8. SAML 2.0 plugin
9. SCIM 2.0 provisioning plugin
10. #50 Admin UI for SSO, SCIM, roles and audit log (after 3 to 9)
11. Plugin author guide and conformance test suite (written alongside 1 and run against every first-party plugin)

### Wave 5: SDKs (milestone Phase 5, epic #6)

Can start after Gate 2 (a working ingest endpoint) and run in parallel with Waves 2 to 4. Stories are not written yet. Proposed order: web SDK; code generation of typed helpers (needs #14); conformance test suite; Android SDK; ADR on the iOS repository; iOS SDK; decision on React Native and Flutter wrappers; documentation and examples. Mobile is a priority, so request a design review on the SDK API before building the native SDKs.

### Wave 6: Self-hosting, hardening, first production deployment (milestone Phase 6, epic #7)

Starts after Waves 3 and 4. Stories are not written yet. Proposed order: single-file Compose deployment; retention, IP handling and consent controls (unblocks #49); backup, restore and upgrade documentation, tested; threat model and security review; load testing and capacity guidance; operations documentation; Kubernetes guidance; first production deployment.

## 4. Gates and human decisions

| Gate or decision                        | When                    | Who                                                       |
| --------------------------------------- | ----------------------- | --------------------------------------------------------- |
| ADR-0001, ADR-0002 accepted             | End of #14              | Maintainer reviews                                        |
| ADR-0003 accepted                       | #15, before #16 and #17 | Maintainer decides                                        |
| ClickHouse migration tooling            | #17                     | Maintainer decides                                        |
| Gate 1                                  | End of Wave 0           | Maintainer reviews                                        |
| CSS Modules vs layers; React Aria table | End of #35              | Maintainer confirms the ADR                               |
| Charting approach                       | End of #18              | Maintainer confirms the recommendation                    |
| i18n library                            | End of #19              | Maintainer confirms the recommendation                    |
| Gate 2                                  | End of Wave 1           | Maintainer reviews                                        |
| DCO or CLA                              | #20                     | Maintainer decides, before the first outside contribution |
| Name and identifiers                    | #21                     | Maintainer acts, before any public announcement           |
| Design for cohorts and sharing          | #53                     | Maintainer and Claude in a design chat                    |
| New stories for Waves 2, 4, 5, 6        | Start of each wave      | Maintainer approves the list                              |
| Optional queue stage                    | #30                     | Maintainer decides from benchmark results                 |

## 5. Critical path

#13, #14, #15, #16 and #17, then Gate 1, then #22, #23, #26 and #27, then Gate 2, then the query compilers, then the report screens. The UI design system (#36 to #41) and the plugin and SDK work are off the critical path and should fill any idle time, in that order of preference: design system first, because every screen needs it.

## 6. Keeping this plan current

When a ticket is added or closed, update the tables here and the story lists on the epics. When a decision changes the order, say why at the top of the changed wave. The tickets are the source of truth for scope; this document is the source of truth for order.
