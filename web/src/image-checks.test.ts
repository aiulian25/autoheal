import { describe, expect, it } from "vitest";
import type { ContainerView } from "../../src/shared/api.js";
import { IMAGE_CHECK, imageCheckOf, imageChecks } from "./image-checks.js";

const container = (update: Partial<ContainerView["update"]>) =>
  ({
    update: { status: "current", checkedAt: 1, policy: "ask", remote: null, reason: null, ...update },
  }) as ContainerView;

describe("what a host's last image checks know", () => {
  it("calls nothing up to date when nothing here is checked", () => {
    expect(imageChecks([]).allCurrent).toBe(false);
    expect(imageChecks([container({ policy: "off" })]).allCurrent).toBe(false);
  });
  it("calls nothing up to date while a newer version than one of them is out", () => {
    expect(imageChecks([container({}), container({ newerTag: "1.4.0" })]).allCurrent).toBe(false);
    expect(imageChecks([container({}), container({ newerTag: "1.4.0", ignored: "1.4.0" })]).allCurrent).toBe(true);
  });
  it("calls every image up to date when each was checked and found so, since its oldest check", () => {
    const checks = imageChecks([
      container({ checkedAt: 5 }),
      container({ checkedAt: 2 }),
      container({ policy: "off" }),
    ]);
    expect(checks).toEqual({ watched: 2, notChecked: 0, failed: 0, allCurrent: true, oldestCheckAt: 2 });
  });
});

describe("what one container's row says of its image", () => {
  it("is up to date only when it was checked and found so", () => {
    expect(imageCheckOf(container({}))).toBe(IMAGE_CHECK.current);
  });
  it.each([
    ["updates are off for it", { policy: "off" as const }, IMAGE_CHECK.off],
    ["it was never checked", { status: null, checkedAt: null }, IMAGE_CHECK.notChecked],
    [
      "its check could not tell",
      { status: "unknown" as const, reason: "The registry did not answer." },
      IMAGE_CHECK.failed,
    ],
    [
      "its last check failed after an earlier one found it current",
      { reason: "The registry did not answer." },
      IMAGE_CHECK.failed,
    ],
    ["a newer image waits", { status: "available" as const }, IMAGE_CHECK.waiting],
  ])("says so, never up to date, when %s", (_when, update, says) => {
    expect(imageCheckOf(container(update))).toBe(says);
  });
  it("counts an image that waits as waiting only while updates are on for it", () => {
    expect(imageCheckOf(container({ status: "available", policy: "off" }))).toBe(IMAGE_CHECK.off);
  });
});
