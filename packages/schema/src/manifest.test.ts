import { describe, expect, it } from "vitest"

import type { PlanSnapshot } from "./plan"

import { Manifest, toManifest } from "./manifest"

const snapshot: PlanSnapshot = {
  version: 3,
  published_at: "2026-01-01T00:00:00Z",
  published_by: "alice",
  note: "internal note",
  events: [
    {
      name: "signup",
      description: "User signed up",
      mode: "reject",
      properties: [
        {
          name: "plan",
          type: "enum",
          values: ["free", "pro"],
          required: true,
          description: "Chosen plan",
        },
      ],
    },
    {
      name: "click",
      mode: "warn",
      properties: [
        { name: "tags", type: "array", items: "string", required: false },
      ],
    },
  ],
}

describe("toManifest", () => {
  it("projects version, names, descriptions and properties", () => {
    const m = toManifest(snapshot)
    expect(m.manifest_version).toBe(1)
    expect(m.plan_version).toBe(3)
    expect(m.events.map((e) => e.name)).toEqual(["signup", "click"])
    expect(m.events[0]?.description).toBe("User signed up")
    expect(m.events[0]?.properties).toEqual(snapshot.events[0]?.properties)
    expect(Manifest.safeParse(m).success).toBe(true)
  })

  it("omits description key when the event has none", () => {
    expect(toManifest(snapshot).events[1]).not.toHaveProperty("description")
  })

  it("does not leak mode, published_by or note", () => {
    const m = toManifest(snapshot)
    for (const o of [m, ...m.events]) {
      const keys = Object.keys(o)
      for (const k of ["note", "mode", "published_by"]) {
        expect(keys).not.toContain(k)
      }
    }
  })
})

describe("Manifest", () => {
  it("rejects manifest_version 2", () => {
    const m = { ...toManifest(snapshot), manifest_version: 2 }
    expect(Manifest.safeParse(m).success).toBe(false)
  })

  it("rejects duplicate event names with path events", () => {
    const m = toManifest(snapshot)
    const r = Manifest.safeParse({ ...m, events: [m.events[0], m.events[0]] })
    expect(r.error?.issues[0]?.path).toEqual(["events"])
  })

  it("rejects unknown keys", () => {
    const m = { ...toManifest(snapshot), mode: "reject" }
    expect(Manifest.safeParse(m).success).toBe(false)
  })
})
