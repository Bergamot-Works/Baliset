import { describe, expect, it } from "vitest"

import { redactUrl } from "../src/client"
import {
  assertBenchHostAllowed,
  DEFAULT_OUT_DIR,
  parseCli,
  USAGE,
} from "./args"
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

  it("keeps the default candidate and mode lists exactly", () => {
    const cfg = parseCli([], {})
    expect(cfg.candidates).toEqual([
      "events_k1",
      "events_k2",
      "events_k3",
      "events_k1_nopart",
    ])
    expect(cfg.modes).toEqual(["none", "final", "limit1by"])
  })

  it("opts in to events_k3_nopart and final_nmp only when named", () => {
    const cfg = parseCli(
      [
        "--candidates",
        "events_k3,events_k3_nopart,events_truth",
        "--modes",
        "none,final,final_nmp",
      ],
      {},
    )
    // events_truth is always built, so it is accepted and dropped.
    expect(cfg.candidates).toEqual(["events_k3", "events_k3_nopart"])
    expect(cfg.modes).toEqual(["none", "final", "final_nmp"])
    expect(() => parseCli(["--candidates", "events_x"], {})).toThrow(
      /Unknown candidate/,
    )
    expect(USAGE).toContain("events_k3_nopart")
    expect(USAGE).toContain("final_nmp")
  })

  it("opts in to events_k3_pk only when named", () => {
    const cfg = parseCli(
      ["--candidates", "events_k3,events_k3_pk,events_truth"],
      {},
    )
    expect(cfg.candidates).toEqual(["events_k3", "events_k3_pk"])
    expect(parseCli([], {}).candidates).not.toContain("events_k3_pk")
    expect(USAGE).toContain("events_k3_pk")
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

describe("benchmark host check", () => {
  it("allows local hosts", () => {
    for (const url of [
      "http://u:p@localhost:8123/baliset",
      "http://127.0.0.1:8123/baliset",
      "http://[::1]:8123/baliset",
    ]) {
      expect(() => assertBenchHostAllowed(url, false)).not.toThrow()
    }
  })

  it("refuses a remote host", () => {
    expect(() =>
      assertBenchHostAllowed("http://u:p@ch.example.com:8123/baliset", false),
    ).toThrow(/ch\.example\.com.*--allow-non-local/)
  })

  it("allows a remote host with --allow-non-local", () => {
    const cfg = parseCli(["--allow-non-local"], {})
    expect(cfg.allowNonLocal).toBe(true)
    expect(parseCli([], {}).allowNonLocal).toBe(false)
    expect(() =>
      assertBenchHostAllowed("http://ch.example.com:8123/x", true),
    ).not.toThrow()
  })

  it("is described in --help", () => {
    expect(USAGE).toContain("--allow-non-local")
  })
})
