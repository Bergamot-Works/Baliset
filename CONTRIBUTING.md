# Contributing

```sh
mise install   # node + pnpm
mise run setup
mise run check # full run of every project; CI runs `mise run check:affected`; `mise tasks` lists the rest
```

## Sign your commits

Baliset uses the [Developer Certificate of Origin](https://developercertificate.org/) (DCO), not a CLA. Every commit in a pull request needs a `Signed-off-by` line with your real name and the email on the commit:

```sh
git commit -s -m "Fix the thing"   # adds: Signed-off-by: Your Name <you@example.com>
```

By signing off you certify that you wrote the change or have the right to submit it under the project's Apache-2.0 licence. You keep your copyright. If you contribute as part of your job, make sure your employer allows it.

Forgot? Fix the last commit with `git commit --amend -s --no-edit`, or every commit on your branch with `git rebase --signoff origin/main`, then `git push --force-with-lease`. CI runs `mise run dco:check` and fails the pull request if any commit lacks a matching sign-off. Merge commits are exempt. Commits made before the DCO was adopted are not checked. Decision: [ADR-0011](docs/adr/0011-developer-certificate-of-origin.md).

## Local databases

Needs Docker (Compose v2). Works on Apple Silicon and Linux (multi-arch images).

```sh
mise run db:up      # Postgres :5432 and ClickHouse :8123/:9000, bound to localhost, wait until healthy
mise run db:migrate # run migrations for both
mise run db:reset   # delete all local data, restart, migrate
mise run db:down    # stop, keep data
```

Dev credentials (`baliset` / `baliset`, database `baliset`) are local-only.

Style: Prettier (no semicolons, 2 spaces, trailing commas), ESLint, Vitest.

CI (`.github/workflows/ci.yml`) runs one required check, `check`, on pull requests and the merge queue: `nx affected` for lint, format, typecheck and test, then root-file formatting and the license check (`mise run check:affected`). The workflow has read-only `contents` permission. `main` is protected by the "Protect Main" ruleset, which must list `check` as a required status check.

Nx Cloud is optional. Builds, tests and CI work without it; never required of contributors.
Cache only build/test artifacts there (no event data, no secrets).

Dependencies must be Apache-2.0 compatible (no AGPL, SSPL, commercial-only): `mise run license` fails CI on AGPL, SSPL, BUSL, Elastic, Commons Clause and GPL. An exception needs an ADR plus a `name@version` line in `license-allowlist.txt`.

Module boundaries are enforced by Nx tags in lint (`type:app|package|contract|plugin`): plugins may import only `plugin-sdk` and `schema`, apps never import apps. `plugins/rbac/src/boundaries.test.ts` proves violations fail.

Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Report vulnerabilities per [SECURITY.md](SECURITY.md).

## ADRs

Copy `docs/adr/0000-template.md` to `NNNN-title.md`, using the number after the highest existing ADR (skip 0001-0003 while they are reserved, see ADR 0004), and fill it in. Decided architecture items (stack, storage, plugin model, UI approach) are fixed: open an ADR proposal issue and discuss before changing them.
