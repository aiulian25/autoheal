import { z } from "zod";
import { HOME_ASSISTANT_LIMITS } from "../../shared/constants.js";

/*
 * The parts of Home Assistant's registries, states and log Autoheal reads, as its WebSocket API sends them, each
 * read part by part. A part Home Assistant left empty, left out as an older or a newer one may, or filled with what
 * its own never holds reads as not there, and the entry it belongs to is still read. Only an entry without what it
 * is told from the others by is no entry: that one is left out, and the rest are still read.
 */

const textOrNull = z.string().nullable().catch(null);
const textIfAny = z.string().optional().catch(undefined);
const numberIfAny = z.number().optional().catch(undefined);
// States are kept, and changes keep coming: a text no Home Assistant writes so long is not kept. One that tells the
// entity or its state leaves its entry out; any other reads as not there.
const stateText = z.string().max(HOME_ASSISTANT_LIMITS.stateTextCharacters);
const stateTextIfAny = stateText.optional().catch(undefined);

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
  entity_id: stateText,
  state: stateText,
  attributes: z.object({
    device_class: stateTextIfAny,
    friendly_name: stateTextIfAny,
    unit_of_measurement: stateTextIfAny,
    // An update entity's: what it updates, from which version to which, and where it says what changed.
    title: stateTextIfAny,
    installed_version: stateTextIfAny,
    latest_version: stateTextIfAny,
    release_url: stateTextIfAny,
  }),
  last_updated: stateTextIfAny,
  last_reported: stateTextIfAny,
});

// Null in place of the new state when the entity was removed.
export const stateChangeSchema = z.object({ entity_id: stateText, new_state: stateEntrySchema.nullable() });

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
