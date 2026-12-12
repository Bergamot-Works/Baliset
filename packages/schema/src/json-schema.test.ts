import { describe, expect, it } from "vitest"

import { jsonSchemas } from "./json-schema"

describe("jsonSchemas", () => {
  it("has object schemas that serialize", () => {
    expect(Object.keys(jsonSchemas).sort()).toEqual(
      [
        "EventInput",
        "Manifest",
        "ObservedEvent",
        "PlanSnapshot",
        "ProjectSettings",
        "StoredEvent",
        "ViolationRollup",
      ].sort(),
    )
    for (const schema of Object.values(jsonSchemas)) {
      expect(schema).toMatchObject({ type: "object" })
      expect(() => JSON.stringify(schema)).not.toThrow()
    }
  })

  it("closes EventInput and requires event_id", () => {
    expect(jsonSchemas.EventInput).toMatchObject({
      additionalProperties: false,
      required: expect.arrayContaining(["event_id"]),
    })
  })

  it("Manifest has no mode anywhere", () => {
    expect(JSON.stringify(jsonSchemas.Manifest)).not.toContain('"mode"')
  })

  it("PlanSnapshot leaves event properties optional", () => {
    const { events } = jsonSchemas.PlanSnapshot.properties as unknown as {
      events: { items: { required: string[] } }
    }
    expect(events.items.required).not.toContain("properties")
  })

  it("ProjectSettings leaves the defaulted unplanned_mode optional", () => {
    expect(jsonSchemas.ProjectSettings.required ?? []).not.toContain(
      "unplanned_mode",
    )
  })
})
