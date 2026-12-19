import { mkdirSync, writeFileSync } from "node:fs"
// Benchmark CLI. For --batch-size 1000000 or more set
// NODE_OPTIONS=--max-old-space-size=8192 (a warning is printed otherwise).
// --drop-after only drops the database after a fully successful run.
import { getHeapStatistics } from "node:v8"

import { redactUrl } from "../src/client"
import { assertBenchHostAllowed, heapWarning, parseCli, USAGE } from "./args"
import { resolveParams } from "./generator"
import {
  cleanBenchDatabases,
  createBenchClient,
  dictionaryCredentials,
  dropBenchDatabase,
  loadBench,
  readParams,
} from "./loader"
import { newRunId } from "./protocol"
import { outputPaths, renderMarkdown, runBenchmark } from "./runner"

async function main(): Promise<void> {
  const config = parseCli(process.argv.slice(2))
  if (config.help) {
    console.log(USAGE)
    return
  }
  if (!config.url) throw new Error("CLICKHOUSE_URL is not set (or pass --url)")
  assertBenchHostAllowed(config.url, config.allowNonLocal)
  console.log(`ClickHouse: ${redactUrl(config.url)}`)
  const client = createBenchClient(config.url)
  const log = (message: string) => console.log(message)
  try {
    if (config.command === "clean") {
      const dropped = await cleanBenchDatabases(client)
      console.log(`Dropped: ${dropped.join(", ") || "(none)"}`)
      return
    }
    let succeeded = false
    try {
      let params
      if (config.command === "run") {
        params = await readParams(client, config.database)
      } else {
        params = resolveParams(config.params)
        console.log(`Generator parameters: ${JSON.stringify(params)}`)
        const warning = heapWarning(
          params.batchSize,
          getHeapStatistics().heap_size_limit,
        )
        if (warning) console.warn(warning)
        let summary
        try {
          summary = await loadBench(
            client,
            params,
            config.database,
            log,
            dictionaryCredentials(config.url),
            config.insertConcurrency,
            config.candidates,
          )
        } catch (error) {
          // A failed load still leaves a JSON record of the parameters and error.
          mkdirSync(config.out, { recursive: true })
          writeFileSync(
            `${config.out.replace(/\/+$/, "")}/${newRunId()}-load-failed.json`,
            `${JSON.stringify({ complete: false, step: "load", params, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`,
          )
          throw error
        }
        console.log(
          `Loaded ${summary.uniqueEvents} unique events, ${summary.retryRows} retry rows, ${summary.links} links into ${summary.database}`,
        )
        if (config.command === "generate-and-load") {
          succeeded = true
          return
        }
      }
      let paths: ReturnType<typeof outputPaths> | undefined
      const report = await runBenchmark(client, params, {
        database: config.database,
        candidates: config.candidates,
        modes: config.modes,
        states: config.states,
        warmRuns: config.warmRuns,
        orderSeed: config.orderSeed,
        queryTimeoutSeconds: config.queryTimeoutSeconds,
        queryMaxMemoryBytes: config.queryMaxMemoryBytes,
        log,
        // Written after each candidate and state; complete is false until the end.
        onProgress: (partial) => {
          paths = outputPaths(config.out, partial)
          mkdirSync(config.out, { recursive: true })
          writeFileSync(paths.json, `${JSON.stringify(partial, null, 2)}\n`)
        },
      })
      if (!paths) throw new Error("No output was written")
      const markdown = renderMarkdown(report)
      writeFileSync(paths.markdown, markdown)
      console.log(markdown)
      console.log(`Wrote ${paths.json} and ${paths.markdown}`)
      succeeded = true
    } finally {
      if (config.dropAfter && succeeded) {
        await dropBenchDatabase(client, config.database)
      }
    }
  } finally {
    await client.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
