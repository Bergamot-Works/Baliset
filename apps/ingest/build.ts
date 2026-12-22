import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import type { Metafile } from "esbuild"
import { build } from "esbuild"

import { migrationNames } from "@baliset/clickhouse"

const projectRoot = fileURLToPath(new URL(".", import.meta.url))

/**
 * Bundles an entry and its dependencies into `main.mjs`, with a source map and
 * the licenses of the bundled packages next to it.
 */
export async function bundle({
  entry = "src/main.ts",
  outdir,
}: {
  entry?: string
  outdir: string
}) {
  const { metafile } = await build({
    absWorkingDir: projectRoot,
    // Fastify and pino are CommonJS and require Node built-ins, which an ES
    // module can only do through a `require` of its own.
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    bundle: true,
    // The service checks that these are applied; their files are not shipped.
    define: {
      __CLICKHOUSE_MIGRATION_NAMES__: JSON.stringify(migrationNames()),
    },
    entryPoints: [entry],
    format: "esm",
    logLevel: "warning",
    metafile: true,
    outfile: join(outdir, "main.mjs"),
    platform: "node",
    sourcemap: true,
    // Stack frames need the mappings only, not a copy of the source.
    sourcesContent: false,
    target: "node26",
  })

  await writeFile(
    join(outdir, "THIRD_PARTY_NOTICES.txt"),
    await thirdPartyNotices(metafile),
  )
}

async function thirdPartyNotices({ inputs }: Metafile) {
  const directories = new Set(
    Object.keys(inputs).flatMap(
      // Workspace packages resolve to their source, outside node_modules.
      (path) => /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path) ?? [],
    ),
  )
  const notices = await Promise.all(
    [...directories].map((directory) =>
      packageNotice(join(projectRoot, directory)),
    ),
  )

  return [
    "This software includes the following third-party packages.\n",
    ...notices.sort(),
  ].join(`\n${"-".repeat(80)}\n\n`)
}

async function packageNotice(directory: string) {
  const { author, license, name, version } = JSON.parse(
    await readFile(join(directory, "package.json"), "utf8"),
  ) as {
    author?: string | { name: string }
    license?: string
    name: string
    version: string
  }
  const files = (await readdir(directory))
    .filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
    .sort()

  if (!license && files.length === 0) {
    throw new Error(`${name}@${version} states no license`)
  }

  const texts = await Promise.all(
    files.map((file) => readFile(join(directory, file), "utf8")),
  )

  if (texts.length === 0) {
    const holder = typeof author === "string" ? author : author?.name

    texts.push(
      `The package has no license file. It declares the ${license} license${holder ? ` and the author ${holder}` : ""}.`,
    )
  }

  return [
    `${name}@${version} (${license ?? "see below"})`,
    ...texts.map((text) => text.trim()),
  ]
    .join("\n\n")
    .concat("\n")
}

if (import.meta.main) await bundle({ outdir: join(projectRoot, "dist") })
