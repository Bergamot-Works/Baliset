# Contributing

```sh
mise install   # node + pnpm
mise run setup
mise run check # everything CI runs; `mise tasks` lists the rest
```

Style: Prettier (no semicolons, 2 spaces, trailing commas), ESLint, Vitest.

Nx Cloud is optional. Builds, tests and CI work without it; never required of contributors.
Cache only build/test artifacts there (no event data, no secrets).

Dependencies must be Apache-2.0 compatible (no AGPL, SSPL, commercial-only): `mise run license`.
Decisions go in `docs/adr/`.
