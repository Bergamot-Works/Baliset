# 0007. Agent skills policy

Status: accepted · Date: 2026-12-14

## Context

Coding agents make fewer mistakes when they load an up-to-date skill for a library the repository uses. Skills are instructions plus reference files that an agent follows with the repository's permissions, so an installed skill is code the project trusts. The repository needs one rule for where skills come from, how they are pinned and what they may do. Two skills were installed before this decision (React Aria, Zod) under ADR-0005 and the Zod pruning described in `AGENTS.md`; this ADR covers them too.

## Decision

- **Official sources first.** A skill is official when the library's own maintainers publish it, or ship it inside the library's npm package. Install official skills when they exist for a tool in use.
- **Community skills need a recorded reason.** A community skill is added only after its `SKILL.md` and every file it references have been read, and the reason it is preferred (no official skill exists, and the version it targets matches the pinned library version) is recorded in the pull request and in the table below.
- **Read before committing.** Every installed `SKILL.md` is read before commit, and so is any file the installer edits outside `.agents/skills` (for example `AGENTS.md`).
- **Pinned.** Skills are installed with `npx skills add <source> -a codex -s <skill>` and pinned by commit (or content digest for well-known sources) in `skills-lock.json`. Updates are reviewed like dependency updates.
- **No new capabilities.** A skill may not add MCP servers, hooks, scripts that run automatically, or network access. A skill that needs one is not installed without a new ADR. Where an installed skill's text suggests one (for example installing an MCP server), agents ignore the suggestion.
- **No Nx Cloud.** Nx skills that depend on Nx Cloud are not installed, and the Nx MCP server is not enabled. Builds must work without Nx Cloud.
- **Install location.** Skills live in `.agents/skills`, the directory `npx skills add -a codex` writes. `.claude/skills` is a symlink to it. Skills are excluded from Prettier and ESLint.
- **Libraries added later.** Adding a library includes checking for an official skill and recording the result in the pull request.

## Installed skills

| Skill                                                                                  | Source                        | Kind                                                                       | Pin                                     |
| -------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------- | --------------------------------------- |
| `nx-workspace`, `nx-run-tasks`, `nx-generate`, `nx-plugins`, `link-workspace-packages` | `nrwl/nx-ai-agents-config`    | Official (Nx maintainers)                                                  | commit `774bfa4`                        |
| `clickhouse-best-practices`, `clickhouse-js-node-troubleshooting`                      | `ClickHouse/agent-skills`     | Official (ClickHouse Inc.), Apache-2.0                                     | commit `0f0d2a0`                        |
| `vitest`                                                                               | `antfu/skills`                | Community                                                                  | commit `816b8d1`                        |
| `typescript-strict`                                                                    | `microsoft/typescript-skills` | Microsoft-published; not confirmed to come from the TypeScript maintainers | commit `7b3a142`                        |
| `react-aria`                                                                           | `react-aria.adobe.com`        | Official (Adobe), see ADR-0005                                             | well-known digest in `skills-lock.json` |
| `zod`                                                                                  | `anivar/zod-skill`            | Community                                                                  | commit `619b0fb`                        |

Notes:

- **Nx.** Only the five general skills are installed. `monitor-ci`, `nx-cloud-*`, `nx-import` and the Nx Cloud plugin skills are not, because they require Nx Cloud or a task the repository does not do.
- **ClickHouse.** The `clickhouse-best-practices` rule `agent-connect-mcp` recommends installing an MCP server with `pip`; per the rule above agents do not follow it. The `chdb-*`, `clickstack-*`, `infra-*`, `clickhouse-architecture-advisor`, `clickhouse-managed-postgres-rca` and `clickhouse-js-node-rowbinary` skills are not installed. `infra-postgres` is a ClickHouse Cloud tool, not an official Postgres skill. `clickhouse-js-node-coding` is deferred until the ClickHouse client is chosen.
- **Vitest.** No official skill exists. The community skill is generated from the Vitest repository at 5.1.0-beta.1 and the repository pins Vitest 5.1.x, so its references match. Its examples use plain Vitest, which is what the repository uses. Revisit it when Vitest moves to a new minor version.
- **TypeScript strict.** A single `SKILL.md` with no scripts or references. It forbids new `any`, double assertions and `@ts-ignore`, and requires a pass/fail ledger of checks, which fits the repository's strict settings. Its "add a build script" advice is not in this skill. Run checks through `mise` and Nx, not `package.json` scripts.
- **Zod and React Aria.** Unchanged; see `AGENTS.md` and ADR-0005.

## Research: tools without an installed skill

- **Postgres:** no official skill (the PostgreSQL project publishes none). Not installed.
- **ESLint:** no official skill; the ESLint repository only carries an `AGENTS.md` for contributors to ESLint itself. Not installed.
- **Prettier:** none found. Not installed.
- **typescript-eslint:** its published skills are for contributing to typescript-eslint, not for using it. Not installed.
- **TypeScript:** `microsoft/typescript-skills` publishes five skills. Only `typescript-strict` is installed (see the notes above). `typescript-project-setup` tells agents to add build scripts to `package.json`, which contradicts ADR-0004. `typescript-publish-types`, `typescript-build-references` and `typescript-update` are task-specific; read `typescript-update` before a TypeScript upgrade.

## Alternatives

- **Install every skill from each source.** Rejected: most are unrelated to the stack, some need Nx Cloud or a cloud account, and each adds instructions agents will follow.
- **Use MCP documentation servers instead of skills.** Rejected: they run unpinned network-fetched code (see ADR-0005).
- **Vendor skills under `.claude/skills`.** Rejected: `.agents/skills` is what the installer writes for the tool-neutral layout, and the symlink keeps Claude Code working.

## Consequences

- Skills are reviewed like dependencies: a pinned commit, a read `SKILL.md` and a recorded reason.
- Agents may still fetch documentation themselves; this policy covers only installed skills.
- A skills update that restores pruned files must be reviewed before commit.
