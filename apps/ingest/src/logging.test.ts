import { describe, expect, it } from "vitest"

import { describeError } from "./logging"

const MARKER = "secret-marker"

function withStatus(error: Error, statusCode: number) {
  return Object.assign(error, { code: "SOME_CODE", statusCode })
}

describe("describeError", () => {
  it("keeps type, code, status and frames of a server error", () => {
    const result = describeError(withStatus(new TypeError(MARKER), 503))

    expect(result).toEqual({
      type: "TypeError",
      code: "SOME_CODE",
      statusCode: 503,
      stack: expect.stringMatching(/^at .*logging\.test\.ts/),
    })
    expect(JSON.stringify(result)).not.toContain(MARKER)
  })

  it("has no stack below 500", () => {
    expect(describeError(withStatus(new Error(MARKER), 400))).toEqual({
      type: "Error",
      code: "SOME_CODE",
      statusCode: 400,
    })
  })

  it.each([
    ["no status", undefined],
    ["a status that is not an error", 200],
    ["a status out of range", 700],
  ])("treats an error with %s as 500", (_name, statusCode) => {
    const error = Object.assign(new Error("x"), { statusCode })

    expect(describeError(error).statusCode).toBe(500)
  })

  it("names an error without a constructor", () => {
    const error = Object.defineProperty(new Error(MARKER), "constructor", {
      value: undefined,
    })

    expect(describeError(error)).toMatchObject({
      type: "Error",
      statusCode: 500,
    })
  })

  it("removes a multi-line message that imitates a frame", () => {
    const error = new Error(`first\n    at ${MARKER} (a.ts:1:1)\nlast`)
    const { stack } = describeError(error)

    expect(stack).toMatch(/^at .*logging\.test\.ts/)
    expect(stack).not.toContain(MARKER)
  })

  it("keeps the frames of an error without a message", () => {
    const error = new Error()

    // Set here because Vitest formats this header differently from Node.
    error.stack = "Error\n    at run (a.ts:1:1)"

    expect(describeError(error).stack).toBe("at run (a.ts:1:1)")
  })

  it.each(["message", "name"] as const)(
    "drops every frame when %s no longer matches the stack",
    (property) => {
      const error = new Error(`first\n    at ${MARKER} (a.ts:1:1)`)

      // The stack is formatted on first access, with the values of that moment.
      expect(error.stack).toContain(MARKER)
      error[property] = "changed"

      expect(describeError(error)).toEqual({ type: "Error", statusCode: 500 })
    },
  )

  it.each([
    [MARKER, "string"],
    [{ message: MARKER, stack: `at ${MARKER}` }, "object"],
    [null, "object"],
    [undefined, "undefined"],
  ])("reduces the thrown value %j to its type", (value, type) => {
    expect(describeError(value)).toEqual({ type, statusCode: 500 })
  })
})
