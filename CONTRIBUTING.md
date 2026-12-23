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

Forgot? Fix the last commit with `git commit --amend -s --no-edit`, or every commit on your branch with `git rebase --signoff origin/main`, then `git push --force-with-lease`. CI runs `mise run dco:check` and fails the pull request if any commit lacks a matching sign-off. Merge commits are exempt. Commits made before the DCO was adopted are not checked. Edits made in the GitHub web editor are signed off automatically. Pull requests are squash-merged with every commit message kept in the squash commit, so the sign-offs end up in `main`'s history. Decision: [ADR-0011](docs/adr/0011-developer-certificate-of-origin.md).

## Pull requests

Fill in the pull request template. CI runs `mise run pr:check` on the pull request description and fails until it has a summary under "What and why", a linked issue (`Closes #123`, `Refs #123`, or `No issue: <reason>`), and every checkbox ticked. Delete a whole template section (new dependencies, UI changes) that does not apply to your change instead of leaving its boxes unticked. Editing the description re-runs the check.

## Local databases

Needs Docker (Compose v2). Works on Apple Silicon and Linux (multi-arch images).

```sh
mise run db:up      # Postgres :5432 and ClickHouse :8123/:9000, bound to localhost, wait until healthy
mise run db:migrate # run migrations for both
mise run db:reset   # delete all local data, restart, migrate
mise run db:down    # stop, keep data
```

Dev credentials (`baliset` / `baliset`, database `baliset`) are local-only.

## Local ingest service

```sh
mise run dev:ingest  # run from source, restarting on changes
mise run ingest:up   # needs Docker: build the image, start it, check /health
mise run ingest:logs # print the container's logs
mise run ingest:down # stop and remove the container (databases keep running)
```

The service needs migrated databases: run `mise run db:migrate` first. `GET /health` says that the process is up, `GET /ready` that both stores are migrated and answering.

### API keys

```sh
mise run keys:create                  # project "default", environment "development"; prints the key once
mise run keys:create -- --project shop --environment production --name web
mise run keys:list                    # id, project, environment, name, prefix, revoked
mise run keys:revoke -- <id>          # takes effect within 60 seconds
```

They use the local database unless `DATABASE_URL` is set. With more than one organization, add `--org <slug>`.

### Send an event

With `mise run dev:ingest` or `mise run ingest:up` running, and a key in `$KEY` (`KEY=$(mise run keys:create)` sets it):

```sh
curl http://127.0.0.1:3001/events \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/vnd.baliset.v1+json" \
  -d '{"events":[{
    "event_id": "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
    "event_name": "checkout_started",
    "timestamp": "'"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"'",
    "distinct_id": "user_1",
    "properties": {},
    "context": { "sdk": { "name": "curl", "version": "0" }, "platform": "server" }
  }]}'
# {"accepted":1,"rejected":[]}
```

`event_id` is a UUIDv7 that the client makes up, a new one for every event. The statuses, rejection codes and limits are in [ADR-0013](docs/adr/0013-batch-ingest-contract.md).

## Style and CI

Style: Prettier (no semicolons, 2 spaces, trailing commas), ESLint, Vitest.

CI (`.github/workflows/ci.yml`) runs one required check, `check`, on pull requests and the merge queue. On pull requests it first verifies the DCO sign-offs and the pull request description; then `nx affected` for lint, format, typecheck, test and build, then root-file formatting and the license check (`mise run check:affected`). It also builds the ingest image and fails unless its container reports healthy (`mise run ingest:up`). Dependabot pull requests skip the sign-off and description checks. The workflow has read-only `contents` permission. `main` is protected by the "Protect Main" ruleset, which lists `check` as a required status check (source: GitHub Actions) and uses a squash-only merge queue.

Pull requests get `area:*` labels from the paths they touch (`.github/labeler.yml`). Dependabot opens weekly update pull requests (npm grouped by minor and patch, GitHub Actions, the compose images in `deploy/compose`, the ingest base image); TypeScript stays on `~6.0` per ADR-0004. A maintainer reviews and merges them, and `check` still has to pass. Secret scanning with push protection and CodeQL are enabled on the repository.

Nx Cloud is optional. Builds, tests and CI work without it; never required of contributors.
Cache only build/test artifacts there (no event data, no secrets).

Dependencies must be Apache-2.0 compatible (no AGPL, SSPL, commercial-only): `mise run license` fails CI on AGPL, SSPL, BUSL, Elastic, Commons Clause and GPL. An exception needs an ADR plus a `name@version` line in `license-allowlist.txt`.

Module boundaries are enforced by Nx tags in lint (`type:app|package|contract|plugin`): plugins may import only `plugin-sdk` and `schema`, apps never import apps. `plugins/rbac/src/boundaries.test.ts` proves violations fail.

Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Report vulnerabilities per [SECURITY.md](SECURITY.md).

## ADRs

Copy `docs/adr/0000-template.md` to `NNNN-title.md`, using the number after the highest existing ADR (skip 0001-0003 while they are reserved, see ADR 0004), and fill it in. Decided architecture items (stack, storage, plugin model, UI approach) are fixed: open an ADR proposal issue and discuss before changing them.
