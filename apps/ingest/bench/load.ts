import autocannon from "autocannon"

interface LoadOptions {
  body: string
  connections: number
  duration: number
  url: string
}

/** Posts `body` for `duration` seconds. Fails on any error or non-2xx response. */
export async function load(options: LoadOptions) {
  const result = await autocannon({
    ...options,
    headers: { "content-type": "application/json" },
    method: "POST",
  })

  // A failed request is cheaper than a validated one and would flatter the result.
  if (result.errors > 0 || result.non2xx > 0) {
    throw new Error(
      `${options.url}: ${result.errors} errors, ${result.non2xx} non-2xx responses`,
    )
  }

  // A connection closed without a reply does not count as an error.
  if (result["2xx"] === 0) {
    throw new Error(`${options.url}: 0 completed requests`)
  }

  return result
}
