import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

describe("main", () => {
  it("exits non-zero on invalid config, naming the variable but not its value", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/main.ts"],
      {
        cwd: projectRoot,
        env: { ...process.env, PORT: "secret-marker" },
        encoding: "utf8",
        timeout: 20_000,
      },
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("PORT")
    expect(result.stdout + result.stderr).not.toContain("secret-marker")
  }, 30_000)
})
