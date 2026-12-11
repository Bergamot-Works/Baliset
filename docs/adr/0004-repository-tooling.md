# 0004. Repository tooling and layout deviations

Status: accepted · Date: 2026-12-10 · Issue: #8

## Context

Issue #8 scaffolds the monorepo. The proposed layout and tooling in `docs/handoff.md` were a starting point; changes must be recorded here. (0001–0003 are reserved for the event envelope, tracking plan and tenancy ADRs.)

## Decision

- **Scripts live only in `mise.toml`.** No `scripts` in any `package.json`. mise also pins Node (`26`) and pnpm (`12.29.0`).
- **Nx runs per-project targets** (`lint`, `format`, `typecheck`, `test`, `test:e2e`), defined once in `nx.json` `targetDefaults` with the `nx:run-commands` executor. Each project opts in via a `project.json`. mise tasks call `pnpm exec nx ...`.
- **Local binaries run with `pnpm exec`**, not `pnpx`: `pnpx` is `pnpm dlx` and ignores the pinned local tools.
- **`sdks/android` is deferred** until the service works and the ingestion API contract is defined. No SDK directories exist yet.
- **Module boundaries:** tags `type:app`, `type:package`, `type:contract` (`schema`, `plugin-sdk`), `type:plugin`. Plugins may depend only on `type:contract`. Each project sets `main: ./src/index.ts` so the `@nx/enforce-module-boundaries` rule resolves imports.
- **TypeScript is pinned to `~6.0`** because typescript-eslint does not yet support 7.
- **Style:** Prettier (no semicolons, 2 spaces, trailing commas), ESLint with `eslint-plugin-perfectionist` import sorting, Vitest.
- **Nx Cloud is optional.** `nx.json` has no cloud config; CI passes a token only if the secret exists.

## Alternatives

- Targets inferred from `package.json` scripts: rejected, scripts must live in mise.
- Nx plugins (`@nx/eslint`, `@nx/vitest`) to infer targets: more dependencies and generated config for what a few `run-commands` defaults do.

## Consequences

- Adding a project means adding a `project.json` with the targets it needs.
- Nx caches `lint`, `format`, `typecheck`, `test` locally; `test:e2e` is never cached.
- Revisit Nx plugin-inferred targets if the target config grows per-project exceptions.
