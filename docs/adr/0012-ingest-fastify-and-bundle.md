# 0012. Ingest service uses Fastify and ships as a bundle

Status: accepted · Date: 2026-12-21

## Context

Ingest is a separate, lean HTTP service that receives event batches. It is not part of the API, which is planned on NestJS with its Fastify adapter. Two things have to be fixed before endpoints are added: the HTTP framework, and how the TypeScript source becomes something Node runs in production.

Workspace packages are TypeScript source with extensionless imports (`main: ./src/index.ts`, ADR-0004). Plain Node 26 cannot import them (`ERR_MODULE_NOT_FOUND`), so ingest cannot depend on `@baliset/schema`, which holds the event envelope (ADR-0001), without a build step or a loader.

## Decision

1. **Fastify.** The maintainer chose Fastify so that ingest and the planned API can share one HTTP stack: one set of hooks, logging and error behaviour to know, and one server to keep patched. The service contract stays plain HTTP plus the event schema. No client depends on Fastify, so the framework can be replaced without changing a client.
2. **The production output is a bundle.** `apps/ingest/build.ts` uses esbuild to write one ES module for Node 26, `main.mjs`, with a source map and `THIRD_PARTY_NOTICES.txt`, the licences of every npm package in the bundle. Fastify and pino are CommonJS and require Node built-ins, so a banner defines `require` through `createRequire`; without it the bundle fails at start.
3. **The image contains the bundle, not the source tree.** A multi-stage Dockerfile builds the bundle, then copies it with the project's `LICENSE` and `NOTICE` into a slim Node 26 image that runs as a non-root user. There is no `node_modules`, `tsx` or package manager for the service in it. The process starts with `--enable-source-maps`, so stack frames name the TypeScript source.
4. **`tsx` is not in the production image.** Outside it, `tsx` runs the source for `mise run dev:ingest`, the build script, some tests and the benchmark. The bundler does not type-check; `typecheck` stays a separate target. A test builds the bundle into a directory outside the repository and starts it there, so a dependency left out of the bundle fails the test.
5. **The Zod schemas are the authority for request validation.** Fastify's built-in JSON Schema validation is not used for events, and it is not a reason for choosing Fastify:
   - The exported JSON Schema leaves out the Zod refinements: the key count, nesting depth, `__proto__` and event size limits of ADR-0001.
   - Fastify's default Ajv options change the input instead of rejecting it (`removeAdditional: true`, `coerceTypes: 'array'`), which conflicts with the strict envelope.

   JSON Schema validation may later be added as a fast check before Zod, never instead of it. It must then set `removeAdditional: false` and `coerceTypes: false`, and handle the schema's draft: the exported schemas declare JSON Schema draft 2020-12, which Fastify's default Ajv instance does not know (see the check below).

   Fastify's default JSON parser also runs before Zod and rejects some bodies with a 400. In `properties`, these are a `__proto__` key, which Zod rejects too, and a `constructor` object with a `prototype` key, which Zod accepts. In the second case the parser is stricter than the schema.

### Validation check

Fastify 5.12.10 with `@fastify/ajv-compiler` 4.0.9, given the exported `EventInput` JSON Schema as the body schema. The `$schema` keyword was removed for this measurement. As exported, the schema does not load: Fastify fails at `ready()` with `FST_ERR_SCH_VALIDATION_BUILD`, `no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`.

| Event                         | Zod    | Fastify, default options             | Fastify, both options off |
| ----------------------------- | ------ | ------------------------------------ | ------------------------- |
| Valid                         | accept | accept                               | accept                    |
| Unknown top-level field       | reject | accept, field silently removed       | reject                    |
| `event_name` is the number 42 | reject | accept, changed to the string `"42"` | reject                    |
| 101 keys in `properties`      | reject | accept                               | accept                    |

## Benchmark

This is supporting evidence, not a gate. The same handler (parse a JSON batch, validate it with Zod, answer with a count) ran on Fastify and on Hono, without authentication or storage.

- Machine: Apple M1 Max, 10 cores, 64 GiB, macOS 26.7.3, Node 26.14.0. It is a laptop, was running on battery with low power mode off, and other applications were open.
- Versions: Fastify 5.12.10, Hono 5.0.3 with `@hono/node-server` 2.1.13, Zod 4.6.7, autocannon 9.0.0.
- Load: 100 events of 1,024 bytes each (a 102,512 byte body), 50 connections, 5 s warm-up, then 30 s measured. The batch size is an assumption, not a limit of the service.
- Each server ran alone in its own process, with its default options and JSON parser and with logging off. The load generator ran on the same machine. Every response was a 200.

| Run | Load average before (1 min) | Fastify requests/s | Hono requests/s | Fastify p50 / p99 | Hono p50 / p99 |
| --- | --------------------------- | ------------------ | --------------- | ----------------- | -------------- |
| 1   | 3.6                         | 1,003.9            | 1,143.8         | 48 / 96 ms        | 42 / 83 ms     |
| 2   | 3.5                         | 998.27             | 1,133.8         | 48 / 97 ms        | 43 / 83 ms     |
| 3   | 8.0                         | 1,024.3            | 1,172.57        | 47 / 94 ms        | 42 / 83 ms     |

**Hono was about 14% faster in all three runs.** The benchmark therefore does not support Fastify on speed; the decision rests on sharing a stack with the planned API. At this batch size Fastify handled about 100,000 events per second in one process.

A separate, one-off timing of the steps inside one process, on the same batch, took 0.64 ms for Zod validation, 0.16 ms for `JSON.parse` and 0.23 ms for `secure-json-parse`, the parser Fastify uses to reject prototype-poisoning keys. Validation is thus the largest single cost measured, and it is the same on both frameworks. The parser accounts for part of the difference between them; the rest was not investigated. `mise run bench:ingest` does not reproduce these three timings.

`mise run bench:ingest` repeats the comparison in the table. It is not part of CI.

## Alternatives

- **Hono.** Faster in the benchmark above, but it would be a second HTTP stack next to the one planned for the API.
- **Run the source with `tsx` in production.** Rejected: it ships a transpiler in the image self-hosters run.
- **Node's native TypeScript support.** Rejected: it needs explicit file extensions in the imports of every workspace package, and it does not support enums or parameter properties. NestJS code commonly uses parameter properties for injection, so the planned API would be restricted too.

## Consequences

- A new workspace dependency of ingest needs a line in the root `.dockerignore`, which lists what may enter the image build.
- Bundled packages are not visible as `node_modules` in the image, so a scanner that looks for installed packages will not find them. The lockfile and the notices file are the record.
- A dependency that loads files or modules by a computed path may not survive bundling. The bundle test covers what the service does at start, on requests and on shutdown.
- The Node major version appears in `mise.toml`, in the esbuild target and in the Dockerfile, and has to change in all three together. Dependabot ignores Node majors for the Dockerfile for that reason.
- Hono, `@hono/node-server` and autocannon are development dependencies for the benchmark only. They are not in the bundle.
