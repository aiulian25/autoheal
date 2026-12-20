import { z } from "zod";

/*
 * The parts of Home Assistant's registries, states and log Autoheal reads, as its WebSocket API sends them, each
 * read part by part. A part Home Assistant left empty, left out as an older or a newer one may, or filled with what
 * its own never holds reads as not there, and the entry it belongs to is still read. Only an entry without what it
 * is told from the others by is no entry: that one is left out, and the rest are still read.
 */

const textOrNull = z.string().nullable().catch(null);
const textIfAny = z.string().optional().catch(undefined);
const numberIfAny = z.number().optional().catch(undefined);

export const areaEntrySchema = z.object({ area_id: z.string(), name: z.string() });

export const deviceEntrySchema = z.object({
  id: z.string(),
  name: textOrNull,
  name_by_user: textOrNull,
  manufacturer: textOrNull,
  model: textOrNull,
  area_id: textOrNull,
  // Each begins with the integration that knows the device; what follows is that integration's own, and not read.
  identifiers: z.array(z.tuple([z.string()], z.unknown())).catch([]),
  via_device_id: textOrNull,
  disabled_by: textOrNull,
});

export const entityEntrySchema = z.object({
  entity_id: z.string(),
  device_id: textOrNull,
  platform: z.string(),
  // An integration may give a number, and Home Assistant keeps it as one: it is read as its text.
  unique_id: z.union([z.string(), z.number()]).transform((uniqueId) => String(uniqueId)),
  disabled_by: textOrNull,
  translation_key: textOrNull,
  // The room it was put in itself, and whether it is a setting or a diagnostic: what the home review goes by.
  area_id: textOrNull,
  entity_category: textOrNull,
});

export const stateEntrySchema = z.object({
  entity_id: z.string(),
  state: z.string(),
  attributes: z.object({
    device_class: textIfAny,
    friendly_name: textIfAny,
    unit_of_measurement: textIfAny,
    // An update entity's: what it updates, from which version to which, and where it says what changed.
    title: textIfAny,
    installed_version: textIfAny,
    latest_version: textIfAny,
    release_url: textIfAny,
  }),
  last_updated: textIfAny,
  last_reported: textIfAny,
});

// Null in place of the new state when the entity was removed.
export const stateChangeSchema = z.object({ entity_id: z.string(), new_state: stateEntrySchema.nullable() });

export const logRecordSchema = z.object({
  name: textIfAny,
  message: z.array(z.string()).optional().catch(undefined),
  level: textIfAny,
  source: z.tuple([z.string(), z.number()]).optional().catch(undefined),
  exception: textIfAny,
  count: numberIfAny,
  timestamp: numberIfAny,
});

export type AreaEntry = z.infer<typeof areaEntrySchema>;
export type DeviceEntry = z.infer<typeof deviceEntrySchema>;
export type EntityEntry = z.infer<typeof entityEntrySchema>;
export type StateEntry = z.infer<typeof stateEntrySchema>;
export type StateChange = z.infer<typeof stateChangeSchema>;
