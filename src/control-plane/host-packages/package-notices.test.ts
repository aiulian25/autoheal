import { describe, expect, it } from "vitest";
import { NOTIFY_TEXT, PACKAGE_NOTICE_LIMITS } from "../../shared/constants.js";
import { baselineOf, newSince, noticeKey, type NoticeEntry } from "./package-notices.js";

const entry = (name: string, more: Partial<NoticeEntry> = {}): NoticeEntry => ({
  name,
  architecture: "amd64",
  candidate: "1.1",
  security: false,
  offered: true,
  ...more,
});
const before = [entry("curl"), entry("openssl", { security: true })];

describe("what a host's confirmed packages are news of", () => {
  it("is nothing without a baseline, and nothing in the tasks' own mode", () => {
    expect(newSince(null, "apt", [entry("vim")], "all")).toEqual([]);
    expect(newSince(baselineOf("apt", []), "apt", [entry("vim")], "tasks")).toEqual([]);
  });

  it("is a version not seen before, whatever order or time it comes in; the same ones again are none", () => {
    const baseline = baselineOf("apt", before);
    expect(newSince(baseline, "apt", [...before].reverse(), "all")).toEqual([]);
    expect(newSince(baseline, "apt", [...before, entry("vim")], "all").map(({ name }) => name)).toEqual(["vim"]);
    // A changed candidate is a new version.
    expect(newSince(baseline, "apt", [entry("curl", { candidate: "1.2" })], "all")).toHaveLength(1);
    // Another architecture of the same package is another package.
    expect(newSince(baseline, "apt", [entry("curl", { architecture: "i386" })], "all")).toHaveLength(1);
  });

  it("counts only security fixes in the security mode, a fix newly marked security among them", () => {
    const baseline = baselineOf("apt", before);
    const news = [entry("vim"), entry("libssl3", { security: true }), entry("curl", { security: true })];
    expect(newSince(baseline, "apt", news, "security").map(({ name }) => name)).toEqual(["libssl3", "curl"]);
  });

  it("counts one now offered, not only listed apart, as news in the mode for every update alone", () => {
    const baseline = baselineOf("apt", [entry("systemd", { offered: false })]);
    expect(newSince(baseline, "apt", [entry("systemd")], "all")).toHaveLength(1);
    expect(newSince(baseline, "apt", [entry("systemd", { security: false })], "security")).toEqual([]);
  });

  it("knows one batch by one key, in any order, and keeps a bounded baseline", () => {
    expect(noticeKey("h", "apt", before)).toBe(noticeKey("h", "apt", [...before].reverse()));
    expect(noticeKey("h", "apt", before)).not.toBe(noticeKey("h", "apt", [entry("curl", { candidate: "1.2" })]));
    expect(noticeKey("h", "apt", before)).not.toBe(noticeKey("other", "apt", before));
    const many = Array.from({ length: PACKAGE_NOTICE_LIMITS.kept + 10 }, (_, index) => entry(`package-${index}`));
    expect(Object.keys(baselineOf("apt", many))).toHaveLength(PACKAGE_NOTICE_LIMITS.kept);
  });

  it("is told with its names, eight at most, and what becomes of its security fixes", () => {
    const names = Array.from({ length: 10 }, (_, index) => `package-${index}`);
    const body = NOTIFY_TEXT.packageNoticeBody({ names, security: 3, installedAlone: 2, heldBack: 1 });
    expect(body).toBe(
      `${names.slice(0, 8).join(", ")} and 2 more. Of the security fixes, 2 install on their own and 1 are held back.`,
    );
    expect(NOTIFY_TEXT.packageNoticeBody({ names: ["vim"], security: 0, installedAlone: 0, heldBack: 0 })).toBe("vim.");
    expect(NOTIFY_TEXT.packageNotice("Alder", 1, 0)).toBe("Autoheal Alder: 1 new package update");
  });
});
