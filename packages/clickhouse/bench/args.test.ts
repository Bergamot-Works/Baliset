import { describe, expect, it } from "vitest"

import { redactUrl } from "../src/client"
import { DEFAULT_OUT_DIR, parseCli } from "./args"
import { type BenchReport, outputPaths } from "./runner"

describe("cli arguments", () => {
  it("defaults to all, the env URL and the ignored out directory", () => {
    const cfg = parseCli([], { CLICKHOUSE_URL: "http://u:secret@h:8123/x" })
    expect(cfg.command).toBe("all")
    expect(cfg.url).toBe("http://u:secret@h:8123/x")
    expect(cfg.out).toBe(DEFAULT_OUT_DIR)
    expect(DEFAULT_OUT_DIR.endsWith("packages/clickhouse/bench/out")).toBe(true)
    expect(cfg.database).toBe("baliset_bench")
    expect(cfg.modes).toEqual(["none", "final", "limit1by"])
    expect(cfg.warmRuns).toBe(3)
    expect(cfg.queryTimeoutSeconds).toBe(600)
    expect(cfg.insertConcurrency).toBe(1)
    expect(cfg.queryMaxMemoryBytes).toBe(5_000_000_000)
    expect(
      parseCli(["--query-max-memory", "1000"], {}).queryMaxMemoryBytes,
    ).toBe(1000)
    expect(cfg.orderSeed).toBe("")
    expect(
      parseCli(["--order-seed", "x", "--insert-concurrency", "2"], {}),
    ).toMatchObject({ orderSeed: "x", insertConcurrency: 2 })
    expect(parseCli(["--query-timeout", "30"], {}).queryTimeoutSeconds).toBe(30)
  })

  it("parses flags and subsets", () => {
    const cfg = parseCli(
      [
        "run",
        "--rows",
        "10_000",
        "--seed",
        "3",
        "--modes",
        "none,final",
        "--candidates",
        "events_k2",
        "--out",
        "/tmp/o",
        "--database",
        "baliset_bench_a",
      ],
      {},
    )
    expect(cfg.command).toBe("run")
    expect(cfg.params.rows).toBe(10000)
    expect(cfg.params.seed).toBe(3)
    expect(cfg.modes).toEqual(["none", "final"])
    expect(cfg.candidates).toEqual(["events_k2"])
    expect(cfg.out).toBe("/tmp/o")
    expect(parseCli(["--rows", "5"], {}).command).toBe("all")
  })

  it("rejects bad input and foreign database names", () => {
    expect(() => parseCli(["nope"], {})).toThrow(/Usage/)
    expect(() => parseCli(["--database", "baliset"], {})).toThrow(/Refusing/)
    expect(() => parseCli(["--modes", "x"], {})).toThrow(/Unknown mode/)
    expect(() => parseCli(["--rows", "abc"], {})).toThrow(/number/)
  })

  it("never prints the password of a URL", () => {
    const printed = redactUrl("http://baliset:secret@127.0.0.1:8123/baliset")
    expect(printed).not.toContain("secret")
    expect(printed).not.toContain("baliset:")
  })

  it("builds output paths inside the output directory", () => {
    const paths = outputPaths("/tmp/out/", {
      runId: "bench1",
      params: { rows: 10, seed: 2 },
    } as Pick<BenchReport, "runId" | "params"> as BenchReport)
    expect(paths).toEqual({
      json: "/tmp/out/bench1-rows10-seed2.json",
      markdown: "/tmp/out/bench1-rows10-seed2.md",
    })
  })
})
