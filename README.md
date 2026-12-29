<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo/baliset-logo-stacked-dark.svg">
    <img src="docs/brand/logo/baliset-logo-stacked-light.svg" alt="Baliset" width="200">
  </picture>
</p>

# Baliset

**Open-source product analytics you own.**

Baliset is a privacy-first behavioral analytics platform in the class of Amplitude, PostHog and Mixpanel. It is built around deliberate instrumentation: events are defined in a tracking plan and sent through typed SDKs, not autocaptured.

> **Status:** early scaffolding. Only the ingest service runs: it accepts event batches at `POST /events` ([contract](docs/adr/0013-batch-ingest-contract.md)) and stores accepted events in ClickHouse ([configuration](apps/ingest/README.md)). It checks each event against the project's tracking plan and allows unplanned events by default. There is no UI or SDK yet.

## Principles

- **Privacy first.** Data stays where the operator puts it. Collect only what the tracking plan says.
- **Nothing paywalled.** Self-hosting, SSO (SAML, OIDC), OAuth2, SCIM and RBAC ship in the open-source project.
- **Explicit over implicit.** The tracking plan is the contract.
- **Mobile is first-class.** Web, iOS and Android SDKs, with typed event helpers generated from the tracking plan.
- **Easy to self-host.** One Compose file, as few moving parts as possible.

## Architecture

```mermaid
flowchart LR
  SDK[SDKs] -->|batched HTTPS| ING[Ingest service]
  ING -->|validate vs tracking plan| CH[(ClickHouse)]
  API[API: NestJS] --> PG[(Postgres)]
  API -->|compiled report spec| CH
  UI[React SPA] --> API
  API --- PLUG[Plugins: auth, SSO, SCIM, RBAC]
```

TypeScript throughout: NestJS (Fastify) API, a separate lean ingest service, a React SPA using the TanStack suite, Postgres for system data and ClickHouse for events. Both stores sit behind abstractions; the boundary for analytics is the typed report spec, not SQL.

## Repository layout

| Path        | Contents                                                           |
| ----------- | ------------------------------------------------------------------ |
| `apps/`     | `api`, `ingest`, `web`                                             |
| `packages/` | `schema`, `report-spec`, `plugin-sdk`, `sdk-web`, `db`             |
| `plugins/`  | first-party auth plugins: password, OIDC, SAML, OAuth2, SCIM, RBAC |
| `docs/`     | [ADRs](docs/adr/)                                                  |
| `deploy/`   | Compose stack for local development and self-hosting               |

Plugins may import only `plugin-sdk` and `schema`; Nx module-boundary lint rules enforce it.

## Getting started

Requires [mise](https://mise.jdx.dev), which installs the pinned Node and pnpm.

```sh
mise install
mise run setup
mise run check   # lint, format, typecheck, tests, build, license check
```

`mise tasks` lists everything, for example `test:api`, `test:api:e2e`, `test:web`, `lint:fix`, `format`. All scripts live in `mise.toml`; there are no `package.json` scripts.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Decisions are recorded as ADRs in [docs/adr/](docs/adr/). Agents and automation: see [AGENTS.md](AGENTS.md).

## License

[Apache 2.0](LICENSE)
