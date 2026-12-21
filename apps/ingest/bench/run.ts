// Compares Fastify and Hono on one parse-and-validate handler, over HTTP on this
// machine. Supporting evidence for ADR-0012, not part of CI.
import { fork } from "node:child_process"
import { once } from "node:events"
import { cpus, loadavg, release, totalmem } from "node:os"
import { fileURLToPath } from "node:url"

import autocannon from "autocannon"

import type { Framework } from "./servers"

import { createBatch, EVENT_BYTES, EVENT_COUNT } from "./batch"
import { frameworks } from "./servers"

const CONNECTIONS = 50
const WARM_UP_SECONDS = 5
const DURATION_SECONDS = 30

const body = JSON.stringify(createBatch())

async function load(url: string, duration: number) {
  const result = await autocannon({
    body,
    connections: CONNECTIONS,
    duration,
    headers: { "content-type": "application/json" },
    method: "POST",
    url,
  })

  // A failed request is cheaper than a validated one and would flatter the result.
  if (result.errors > 0 || result.non2xx > 0) {
    throw new Error(
      `${url}: ${result.errors} errors, ${result.non2xx} non-2xx responses`,
    )
  }

  return result
}

async function measure(framework: Framework) {
  const server = fork(
    fileURLToPath(new URL("./serve.ts", import.meta.url)),
    [framework],
    { execArgv: ["--import", "tsx"] },
  )

  try {
    const port = await Promise.race([
      once(server, "message").then(([message]) => message as number),
      once(server, "exit").then(([code]) => {
        throw new Error(`The ${framework} server exited with code ${code}`)
      }),
    ])
    const url = `http://127.0.0.1:${port}/batch`

    await load(url, WARM_UP_SECONDS)

    const { latency, requests } = await load(url, DURATION_SECONDS)

    return {
      framework,
      "requests/s": requests.average,
      "p50 ms": latency.p50,
      "p99 ms": latency.p99,
    }
  } finally {
    server.kill()
  }
}

const loadAverage = () =>
  loadavg()
    .map((value) => value.toFixed(1))
    .join(" ")

console.log(
  [
    `${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB`,
    `${process.platform} ${release()}, Node ${process.versions.node}`,
    `${EVENT_COUNT} events of ${EVENT_BYTES} bytes (${Buffer.byteLength(body)} byte body), ${CONNECTIONS} connections, ${WARM_UP_SECONDS} s warm-up, ${DURATION_SECONDS} s measured`,
    `Load average before: ${loadAverage()}`,
  ].join("\n"),
)

const results = []

// One after the other, so that they do not compete for the machine.
for (const framework of frameworks) results.push(await measure(framework))

console.table(results)
console.log(`Load average after: ${loadAverage()}`)
