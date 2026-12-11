import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

const lint = async (file: string, code: string) => {
  const [result] = await new ESLint().lintText(code, { filePath: file })
  return (result?.messages ?? []).filter(
    (m) => m.ruleId === "@nx/enforce-module-boundaries",
  )
}

describe("module boundaries", () => {
  it("lets plugins import contract packages", async () => {
    expect(
      await lint("plugins/rbac/src/a.ts", 'import "@baliset/plugin-sdk"\n'),
    ).toHaveLength(0)
  })
  it("rejects plugins importing core packages", async () => {
    expect(
      await lint("plugins/rbac/src/a.ts", 'import "@baliset/db"\n'),
    ).not.toHaveLength(0)
  })
  it("rejects apps importing other apps", async () => {
    expect(
      await lint("apps/api/src/a.ts", 'import "@baliset/ingest"\n'),
    ).not.toHaveLength(0)
  })
})
