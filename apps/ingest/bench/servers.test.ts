import { describe, expect, it } from "vitest"

import { createBatch } from "./batch"
import { type Framework, frameworks, servers } from "./servers"

async function post(framework: Framework, body: unknown) {
  const { close, port } = await servers[framework]()

  try {
    const response = await fetch(`http://127.0.0.1:${port}/batch`, {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    return { body: await response.json(), status: response.status }
  } finally {
    await close()
  }
}

describe.each(frameworks)("the %s server", (framework) => {
  it("accepts the batch", async () => {
    expect(await post(framework, createBatch())).toEqual({
      body: { accepted: 100 },
      status: 200,
    })
  })

  it("rejects a batch with one invalid event", async () => {
    const { events } = createBatch()
    const last = { ...events.at(-1), unknown_field: true }

    expect(
      await post(framework, { events: [...events.slice(0, -1), last] }),
    ).toEqual({ body: { error: "invalid batch" }, status: 400 })
  })
})
