import { describe, expect, it } from "vitest";
import { JOB_OUTCOMES, JOB_STATUS, POWER, POWER_PHASE } from "../../shared/constants.js";
import { bootedMeanwhile, powerPhase, type PowerHost, type PowerJob } from "./power-phase.js";

const ASKED = 1_000_000;
const DELIVERED = ASKED + 1_000;
const LATER = POWER.silentAfterMilliseconds;
const reboot: PowerJob = {
  id: "j1",
  action: "reboot",
  status: JOB_STATUS.delivered,
  requestedBy: "admin",
  createdAt: ASKED,
  deliveredAt: DELIVERED,
  completedAt: null,
  outcome: null,
  deliveredBootId: "boot-1",
};
const shutdown: PowerJob = { ...reboot, action: "shutdown" };
const A_DAY = 86_400_000;
const BOOT_TAKES = 20_000;
// When the runner that took the job, up again, said that a restart had cut it short.
const CUT_SHORT_AT = DELIVERED + 70_000;
// Another boot than the one the job was delivered on, begun at the time given, or at one the host did not say.
const anotherBoot = (startedAt: number | null) => ({ id: "boot-2", startedAt, saidAt: null });
// Still on the boot it had, reporting a moment ago, Docker and its events up.
const host: PowerHost = {
  boot: { id: "boot-1", startedAt: ASKED - A_DAY, saidAt: DELIVERED + 2_000 },
  lastSeenAt: DELIVERED + 2_000,
  docker: true,
  eventStreamConnected: true,
  connectedSince: null,
};
const phaseOf = (job: PowerJob, shown: Partial<PowerHost>, now: number) =>
  powerPhase(job, { ...host, ...shown }, now)?.phase ?? null;

describe("where a reboot stands", () => {
  it("is asked until its runner takes it, then going down while the host still reports", () => {
    expect(phaseOf({ ...reboot, status: JOB_STATUS.pending, deliveredAt: null }, {}, ASKED + 500)).toBe(
      POWER_PHASE.asked,
    );
    expect(phaseOf(reboot, {}, DELIVERED + 3_000)).toBe(POWER_PHASE.goingDown);
  });

  it("is offline once the host is quiet, and starting when its SSH session answers again before any report", () => {
    const quiet = DELIVERED + 2_000 + LATER;
    expect(phaseOf(reboot, {}, quiet)).toBe(POWER_PHASE.offline);
    expect(phaseOf(reboot, { connectedSince: quiet - 1_000 }, quiet)).toBe(POWER_PHASE.starting);
    // A session connected since before the reboot is not the host coming back.
    expect(phaseOf(reboot, { connectedSince: ASKED - 60_000 }, quiet)).toBe(POWER_PHASE.offline);
    // Its stats come again before its first report on the new boot: still starting, never going down again.
    expect(phaseOf(reboot, { connectedSince: quiet - 1_000, lastSeenAt: quiet }, quiet)).toBe(POWER_PHASE.starting);
  });

  it("is starting on a new boot until Docker's events are back, then ready, then over", () => {
    const back = DELIVERED + 60_000;
    const newBoot = { boot: anotherBoot(back - BOOT_TAKES), lastSeenAt: back };
    expect(phaseOf(reboot, { ...newBoot, eventStreamConnected: false }, back)).toBe(POWER_PHASE.starting);
    const done = { ...reboot, status: JOB_STATUS.succeeded, completedAt: back };
    expect(powerPhase(done, { ...host, ...newBoot }, back + 1_000)).toMatchObject({
      phase: POWER_PHASE.ready,
      finishedAt: back,
    });
    expect(phaseOf(done, newBoot, back + POWER.shownMilliseconds + 1)).toBeNull();
    // Without Docker, back is ready at once.
    expect(phaseOf(reboot, { ...newBoot, docker: false, eventStreamConnected: false }, back)).toBe(POWER_PHASE.ready);
  });

  it("says why it was refused while the host stays up, for a while", () => {
    const refusedAt = DELIVERED + 5_000;
    const refused = {
      ...reboot,
      status: JOB_STATUS.failed,
      completedAt: refusedAt,
      outcome: "Not rebooting: a Proxmox backup is running on this node.",
    };
    expect(powerPhase(refused, { ...host, lastSeenAt: refusedAt }, refusedAt + 1_000)).toMatchObject({
      phase: POWER_PHASE.failed,
      outcome: refused.outcome,
    });
    expect(
      phaseOf(refused, { lastSeenAt: refusedAt + POWER.shownMilliseconds }, refusedAt + POWER.shownMilliseconds + 1),
    ).toBeNull();
  });

  it("follows the host back even when its runner could only say it was interrupted", () => {
    const interrupted = { ...reboot, status: JOB_STATUS.failed, completedAt: DELIVERED + 70_000 };
    const back = { boot: anotherBoot(DELIVERED + 70_000 - BOOT_TAKES), lastSeenAt: DELIVERED + 70_000 };
    expect(phaseOf(interrupted, back, DELIVERED + 71_000)).toBe(POWER_PHASE.ready);
  });

  it("is not back on a boot the host was on before the reboot reached it, however late it showed that boot", () => {
    const shownLate = { boot: anotherBoot(DELIVERED - 60_000), lastSeenAt: DELIVERED + 2_000 };
    expect(phaseOf(reboot, shownLate, DELIVERED + 3_000)).toBe(POWER_PHASE.goingDown);
    // A host that gave no uptime with its boot is taken at its word, as before.
    expect(phaseOf(reboot, { ...shownLate, boot: anotherBoot(null) }, DELIVERED + 3_000)).toBe(POWER_PHASE.ready);
  });
});

describe("a reboot its runner, up again, could only call cut short by its restart", () => {
  const cutShort: PowerJob = {
    ...reboot,
    status: JOB_STATUS.failed,
    completedAt: CUT_SHORT_AT,
    outcome: JOB_OUTCOMES.interruptedByRestart,
  };
  // Heard from by its live figures a moment after its runner's word, and looked at a moment after that.
  const heardFrom = { lastSeenAt: CUT_SHORT_AT + 1_000 };
  const LOOKED_AT = CUT_SHORT_AT + 2_000;

  it("is not refused while the host has yet to say which boot it is on, though it is heard from", () => {
    expect(phaseOf(cutShort, heardFrom, LOOKED_AT)).toBe(POWER_PHASE.goingDown);
  });

  it("is refused once the host has said it is on the boot it had", () => {
    const saidSince = { ...heardFrom, boot: { ...host.boot, saidAt: CUT_SHORT_AT } };
    expect(phaseOf(cutShort, saidSince, LOOKED_AT)).toBe(POWER_PHASE.failed);
  });

  it("is refused at once where its runner said why the host would not go down", () => {
    const refusedByHost = { ...cutShort, outcome: "A backup is running on this host." };
    expect(phaseOf(refusedByHost, heardFrom, LOOKED_AT)).toBe(POWER_PHASE.failed);
  });
});

describe("a boot begun while a job was under way", () => {
  const cutShort = { ...reboot, status: JOB_STATUS.failed, completedAt: CUT_SHORT_AT };
  const WHILE_UNDER_WAY = CUT_SHORT_AT - BOOT_TAKES;

  it("is another boot than the one the job was handed over on, begun after that and before the job ended", () => {
    expect(bootedMeanwhile(cutShort, anotherBoot(WHILE_UNDER_WAY))).toBe(true);
    expect(bootedMeanwhile(cutShort, anotherBoot(CUT_SHORT_AT))).toBe(true);
  });

  it.each([
    ["the boot the job was handed over on", { id: "boot-1", startedAt: WHILE_UNDER_WAY, saidAt: null }],
    ["a boot the host was on before the job reached it", anotherBoot(DELIVERED - BOOT_TAKES)],
    ["a boot begun after the job had ended: another restart", anotherBoot(CUT_SHORT_AT + 1)],
    ["a boot the host gave no uptime with: when it began is not known", anotherBoot(null)],
  ])("is not %s", (_case, boot) => {
    expect(bootedMeanwhile(cutShort, boot)).toBe(false);
  });

  it("is no boot at all for a job that has not ended", () => {
    expect(bootedMeanwhile(reboot, anotherBoot(WHILE_UNDER_WAY))).toBe(false);
  });
});

describe("where a shutdown stands", () => {
  it("is going down while the host reports, off once it is quiet, and over once it is powered on again", () => {
    expect(phaseOf(shutdown, {}, DELIVERED + 3_000)).toBe(POWER_PHASE.goingDown);
    expect(phaseOf(shutdown, {}, DELIVERED + 2_000 + LATER)).toBe(POWER_PHASE.off);
    // Days later, still off: no alarm, the page says it was shut down.
    expect(
      phaseOf(
        { ...shutdown, status: JOB_STATUS.succeeded, completedAt: DELIVERED + 20_000 },
        {},
        DELIVERED + 86_400_000,
      ),
    ).toBe(POWER_PHASE.off);
    const poweredOn = { boot: anotherBoot(DELIVERED + A_DAY - BOOT_TAKES), lastSeenAt: DELIVERED + A_DAY };
    expect(phaseOf(shutdown, poweredOn, DELIVERED + A_DAY)).toBeNull();
  });
});
