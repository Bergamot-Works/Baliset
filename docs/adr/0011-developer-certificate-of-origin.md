# 0011. Contributions are accepted under the Developer Certificate of Origin

Status: accepted · Date: 2026-12-21

## Context

Baliset is Apache-2.0 (see `LICENSE`). Before outside contributors arrive, the project has to decide how it accepts contributions. Apache-2.0 section 5 already licenses any contribution submitted to the project under the same licence, unless the contributor says otherwise, so the question is what extra record, if any, the project asks for. The two common answers are:

- **Developer Certificate of Origin (DCO).** Each commit carries a `Signed-off-by: Name <email>` trailer (`git commit -s`). The contributor certifies that they wrote the change or have the right to submit it under the project's licence. Copyright stays with the contributor, and the project holds no rights beyond the licence.
- **Contributor License Agreement (CLA).** Contributors sign an agreement once, usually through a bot on their first pull request. It grants the project a licence that can be broader than the project's public licence, often including the right to relicense.

## Decision

1. **Use the DCO, version 1.1.** No CLA. Contributions come in under Apache-2.0 and contributors keep their copyright.
2. **Every non-merge commit in a pull request must carry a `Signed-off-by` trailer** whose `Name <email>` equals the commit's author or its committer. The committer match lets a maintainer rebase a contributor's commits without breaking the check. The trailer must be in the last paragraph of the commit message, where `git interpret-trailers` finds it.
3. **Enforcement is a step in the existing `check` job**, not a separate job and not a hosted app. It runs `mise run dco:check` on `pull_request` events only, against the pull request's base and head commits. Putting it in `check` means the "Protect Main" ruleset, which must list `check` as required, needs no change. The task is shell in `mise.toml` (ADR-0004) and uses no third-party Action, so the workflow keeps its read-only `contents` permission.
4. **No history rewrite.** Commits made before this ADR are not checked, since the check covers only commits in a pull request's own range. Maintainers sign off like everyone else from now on.
5. **CONTRIBUTING.md** has a "Sign your commits" section, and the pull request template has a checkbox.

## Alternatives

- **CLA.** Rejected. It keeps the option to relicense or offer a commercial edition, but the project positions itself as open source with an Apache-2.0 commitment, and a CLA signals that relicensing is possible. It adds friction, since employees often need their employer's legal sign-off, and it needs hosted tooling that stores signatures.
- **No policy** (rely on Apache-2.0 section 5 alone). Rejected: it leaves no record of provenance and no check that the contributor had the right to submit the code.
- **A hosted DCO app or a marketplace Action.** Not chosen: it adds a third party with access to pull requests for a check that is a few lines of shell, and the workflow currently runs with read-only permissions.
- **A separate required CI job.** Not chosen: it would require editing the branch ruleset, which lives outside the repository.

## Consequences

- **The project cannot relicense without contributor consent.** Moving to a proprietary or source-available licence, or dual-licensing contributed code, requires every contributor's agreement. Changing from the DCO to a CLA later would mean asking past contributors, so the decision is cheapest now. This is accepted.
- **Contributors must sign off every commit.** The check names the missing trailer and how to add it (`git commit --amend -s`, or `git rebase --signoff`). A forgotten sign-off costs a force-push.
- **Employer-owned code is the contributor's responsibility.** A sign-off certifies the right to submit; CONTRIBUTING tells people who contribute for an employer to make sure it is allowed.
- **Sign-offs live in the pull request's commits, not necessarily on `main`.** The repository allows squash merges only, with the pull request body as the squash commit message, so the squashed commit on `main` has no per-commit trailers. The pull request keeps its original commits on GitHub, and CI ran the check on them. If a record in `main`'s own history is wanted, change the squash message setting to include the commit messages, or have the pull request body carry the trailer; that setting lives outside the repository and is not changed here.
- **Bots.** Bot-authored commits (for example from a dependency updater) would fail the check unless they sign off. No such bot is configured today; exempt or sign them when one is added.
- **Edge case.** If a branch merges in `main` and the base commit the check uses is older than that merge, the commits from `main` fall inside the range and fail. Rebasing onto the current `main` resolves it.
