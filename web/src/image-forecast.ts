import type { HostControlView, OldImageView } from "../../src/shared/api.js";
import { IMAGE_CLEANUP, KEPT_IMAGE_DAYS, MILLISECONDS_PER_DAY } from "../../src/shared/constants.js";
import { TEXT } from "./constants.js";
import { dayIn } from "./format.js";

const text = TEXT.hostImages.forecast;

/**
 * Why an unused image is still on its host and when Autoheal may first remove it, by the host's own clean-up
 * settings: never while the clean-up is off or the host only watches; an image an update replaced once its days for
 * going back are over, at night; any other with the schedule's next run.
 */
export function imageForecast(
  image: Pick<OldImageView, "keptByUpdate" | "unusedSince">,
  control: Pick<HostControlView, "imageCleanup" | "nextCleanupAt" | "timeZone">,
  watching: boolean,
  now: number = Date.now(),
): string {
  if (control.imageCleanup === IMAGE_CLEANUP.off) return text.off;
  if (watching) return text.watching;
  if (!image.keptByUpdate) {
    return control.nextCleanupAt === null
      ? text.nextRun
      : text.nextRunOn(dayIn(control.nextCleanupAt, control.timeZone, now));
  }
  // One without a time was unused already when the dashboard began to note it: its days are over.
  const keptUntil = (image.unusedSince ?? 0) + KEPT_IMAGE_DAYS * MILLISECONDS_PER_DAY;
  return keptUntil > now ? text.keptUntil(dayIn(keptUntil, control.timeZone, now)) : text.keptOver;
}
