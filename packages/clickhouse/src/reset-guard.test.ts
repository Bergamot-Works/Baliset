import { describe, expect, it } from "vitest"

import { assertResetAllowed } from "./reset-guard"

const local = (db: string) => `http://u:p@127.0.0.1:8123/${db}`

describe("assertResetAllowed", () => {
  it("allows baliset and baliset_test_* on local hosts", () => {
    for (const url of [
      local("baliset"),
      local("baliset_test_abc"),
      "http://u:p@localhost:8123/baliset",
      "http://u:p@[::1]:8123/baliset",
    ]) {
      expect(() => assertResetAllowed({ url, env: {} })).not.toThrow()
    }
  })

  it("refuses NODE_ENV=production, even with allowNonLocal", () => {
    const env = { NODE_ENV: "production" }
    expect(() => assertResetAllowed({ url: local("baliset"), env })).toThrow(
      /NODE_ENV=production/,
    )
    expect(() =>
      assertResetAllowed({ url: local("baliset"), env, allowNonLocal: true }),
    ).toThrow(/NODE_ENV=production/)
  })

  it("refuses databases that are not allow-listed", () => {
    for (const db of ["default", "prod", "baliset_test", "baliset2", ""]) {
      expect(() => assertResetAllowed({ url: local(db), env: {} })).toThrow(
        /Refusing to reset database/,
      )
    }
  })

  it("refuses names needing quoting or percent-encoding", () => {
    for (const db of [
      "baliset_test_a%60b",
      "baliset_test_a%20b",
      "baliset%2Ftest",
    ]) {
      expect(() => assertResetAllowed({ url: local(db), env: {} })).toThrow(
        /only letters, digits and underscores/,
      )
    }
  })

  it("refuses non-local hosts", () => {
    expect(() =>
      assertResetAllowed({
        url: "http://u:p@ch.example.com:8123/baliset",
        env: {},
      }),
    ).toThrow(/host "ch.example.com"/)
  })

  it("lets allowNonLocal override only the name and host checks", () => {
    expect(() =>
      assertResetAllowed({
        url: "http://u:p@ch.example.com:8123/prod",
        env: { NODE_ENV: "development" },
        allowNonLocal: true,
      }),
    ).not.toThrow()
  })

  it("refuses system databases, with and without allowNonLocal", () => {
    for (const db of [
      "default",
      "system",
      "information_schema",
      "INFORMATION_SCHEMA",
      "Default",
      "SYSTEM",
    ]) {
      for (const allowNonLocal of [false, true]) {
        expect(() =>
          assertResetAllowed({ url: local(db), env: {}, allowNonLocal }),
        ).toThrow(/system database/)
      }
    }
    expect(() =>
      assertResetAllowed({
        url: "http://u:p@127.0.0.1:8123",
        env: {},
        allowNonLocal: true,
      }),
    ).toThrow(/"default".*system database/)
  })

  it("still allows baliset and custom names with allowNonLocal", () => {
    for (const db of ["baliset", "analytics_prod"]) {
      expect(() =>
        assertResetAllowed({
          url: `http://u:p@ch.example.com:8123/${db}`,
          env: {},
          allowNonLocal: true,
        }),
      ).not.toThrow()
    }
  })

  it("refuses production before the system database check", () => {
    expect(() =>
      assertResetAllowed({
        url: local("default"),
        env: { NODE_ENV: "production" },
        allowNonLocal: true,
      }),
    ).toThrow(/NODE_ENV=production/)
  })
})
