import { describe, expect, it } from "vitest";
import { deviceEntrySchema, entityEntrySchema, stateChangeSchema } from "./home-assistant-entries.js";

describe("what Home Assistant sends, as it is read", () => {
  it("keeps of an entity what the views and the home review go by, and nothing else it was sent", () => {
    const read = {
      entity_id: "light.kitchen_ceiling",
      device_id: "kitchen-ceiling",
      platform: "zha",
      unique_id: "00:00:5e:00:53:25:00:01-1",
      disabled_by: null,
      translation_key: null,
      area_id: "kitchen",
      entity_category: "diagnostic",
    };

    expect(entityEntrySchema.parse({ ...read, icon: "mdi:ceiling-light", labels: ["lights"] })).toEqual(read);
  });

  it("reads a device's identifiers by the integration each begins with, and as none where they are not that", () => {
    const identifiersOf = (identifiers: unknown) =>
      deviceEntrySchema.parse({ id: "fridge-plug", name: "Kitchen Fridge Plug", identifiers }).identifiers;
    const asHomeAssistantKeepsThem = [
      ["zha", "00:00:5e:00:53:25:00:02"],
      ["mqtt", 7, "more"],
    ];

    expect(identifiersOf(asHomeAssistantKeepsThem)).toEqual(asHomeAssistantKeepsThem);
    expect(identifiersOf([[7, "zha"]])).toEqual([]);
    expect(identifiersOf("zha")).toEqual([]);
    expect(identifiersOf(undefined)).toEqual([]);
  });

  it("takes the change of an entity that was removed, and none that says nothing of the state it has now", () => {
    expect(stateChangeSchema.safeParse({ entity_id: "sensor.gone", new_state: null }).success).toBe(true);
    expect(stateChangeSchema.safeParse({ entity_id: "sensor.half" }).success).toBe(false);
  });
});
