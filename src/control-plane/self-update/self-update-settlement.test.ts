import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { heartbeatWith } from "../../../test/support/inventory.js";
import { API_ROUTES, apiPath, type EnrolledHostView, type JobView } from "../../shared/api.js";
import {
  AUDIT_ACTIONS,
  DATABASE_FILE_NAME,
  JOB_ACTION,
  JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK,
  JOB_STATUS,
  SELF_UPDATE,
  SELF_UPDATE_RECORD,
  SELF_UPDATE_STATUS,
  SELF_UPDATE_TEXT,
  SELF_UPDATE_UNREADABLE,
} from "../../shared/constants.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import { DatabaseHandle } from "../database/connection.js";
import { auditEvents, jobs } from "../database/schema.js";
import { AuditLog } from "../audit/audit-log.js";
import { SelfUpdateDatabaseFiles } from "./self-update-database.js";
import { SelfUpdateOutcomeFile, outcomeIn } from "./self-update-outcome.js";
import { settleSelfUpdateRollback } from "./self-update-settlement.js";

const OLD_IMAGE = `sha256:${"1".repeat(64)}`;
const NEW_IMAGE = `sha256:${"2".repeat(64)}`;

describe("an update of Autoheal that went back, and the work its replacement had dispatched", () => {
  let data: string;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let token: string;
  let hostId: string;
  let outcomes: SelfUpdateOutcomeFile;

  beforeEach(async () => {
    data = mkdtempSync(join(tmpdir(), "autoheal-self-update-settle-"));
    controlPlane = await startTestControlPlane({ databasePath: join(data, DATABASE_FILE_NAME) });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
    token = runnerTokenOf(enrolled);
    hostId = enrolled.host.id;
    outcomes = new SelfUpdateOutcomeFile(data);
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    rmSync(data, { recursive: true, force: true });
  });

  // What the helper writes before the database file moves and before the old container is started again. Without an
  // attempt, as a helper from before attempts were kept writes it.
  const wentBack = (settled = false, attempt: string | null = null, startedAt = 1) =>
    outcomes.write(
      {
        status: SELF_UPDATE_STATUS.rolledBack,
        from: OLD_IMAGE,
        to: NEW_IMAGE,
        reference: "autoheal:local",
        startedAt,
        finishedAt: startedAt + 1,
        message: SELF_UPDATE_TEXT.notHealthy,
        recovery: null,
        dataRestored: true,
        attempt,
      },
      { settled },
    );

  // A runner reports the host, then collects whatever is waiting for it.
  const report = async () =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({ dryRun: false }),
      headers: { authorization: `Bearer ${token}` },
    });
  // The runner's own call for what is waiting: the one that hands jobs out.
  const collected = async () => {
    const answer = await controlPlane.runnerApp.inject({
      method: "GET",
      url: RUNNER_ROUTES.work,
      headers: { authorization: `Bearer ${token}` },
    });
    return (answer.json<{ jobs?: { id: string }[] }>().jobs ?? []).map(({ id }) => id);
  };
  const askRestart = async (containerName: string) =>
    (
      await admin.post(apiPath(API_ROUTES.containerActions, { hostId, containerName }), {
        action: JOB_ACTION.restart,
      })
    ).json<JobView>();
  // Read again no further apart than a test can wait.
  const QUICK_READS = { reads: 3, pauseMilliseconds: 5 };
  const settle = (from: SelfUpdateOutcomeFile = outcomes) =>
    settleSelfUpdateRollback(
      controlPlane.services.databaseHandle,
      from,
      controlPlane.services.auditLog,
      controlPlane.clock.now,
      QUICK_READS,
    );
  const jobNow = (id: string) =>
    controlPlane.services.databaseHandle.database
      .select()
      .from(jobs)
      .all()
      .find((job) => job.id === id)!;
  const audit = async () => JSON.stringify((await admin.get(API_ROUTES.audit)).json());

  it("closes a job the hosts may already have carried out, rather than handing it out a second time", async () => {
    await report();
    const job = await askRestart("paperless");
    expect(await collected()).toContain(job.id);
    expect(jobNow(job.id).status).toBe(JOB_STATUS.delivered);
    wentBack();

    const settlement = await settle();

    expect(settlement).toEqual({ cancelledIncidents: 0 });
    expect(jobNow(job.id)).toMatchObject({
      status: JOB_STATUS.expired,
      outcome: JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK,
    });
    // The runner asks again, as it does after the control plane restarts: nothing is handed to it.
    expect(await collected()).toEqual([]);
    expect(await audit()).toContain(AUDIT_ACTIONS.selfUpdateRollbackSettled);
  });

  it("closes one that was still waiting for its host too, so a restored row cannot be dispatched at all", async () => {
    await report();
    const job = await askRestart("paperless");
    expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);
    wentBack();

    await settle();

    expect(jobNow(job.id).status).toBe(JOB_STATUS.expired);
    expect(await collected()).toEqual([]);
  });

  it("settles once, and leaves work alone when no update put the database back", async () => {
    await report();
    const job = await askRestart("paperless");

    // No record at all, and a record of an update that did not touch the database: both leave the job waiting.
    expect(await settle()).toBeNull();
    outcomes.write({
      status: SELF_UPDATE_STATUS.rolledBack,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: "autoheal:local",
      startedAt: 1,
      finishedAt: 2,
      message: SELF_UPDATE_TEXT.notHealthy,
      recovery: null,
    });
    expect(await settle()).toBeNull();
    expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);

    wentBack();
    expect(await settle()).not.toBeNull();
    expect(outcomeIn(outcomes.read())).toMatchObject({ dataRestored: true, settled: true });
    // A later start of the same control plane finds it done, and does not close newer work again.
    const after = await askRestart("paperless");
    expect(await settle()).toBeNull();
    expect(jobNow(after.id).status).toBe(JOB_STATUS.pending);
  });

  it("settles an update once, even when a helper from before the mark was kept wrote its record over", async () => {
    await report();
    wentBack();
    expect(await settle()).not.toBeNull();
    const after = await askRestart("paperless");
    // The same update written again without the mark, as a helper did at each step.
    wentBack();

    expect(await settle()).toBeNull();
    expect(jobNow(after.id).status).toBe(JOB_STATUS.pending);
    expect(outcomeIn(outcomes.read())).toMatchObject({ dataRestored: true, settled: true });
  });

  it("keeps the mark through later writes of the same update, and starts a new update without it", () => {
    wentBack(true);
    const { audited: _audited, settled: _settled, ...same } = outcomeIn(outcomes.read())!;
    outcomes.write({ ...same, status: SELF_UPDATE_STATUS.failed, message: SELF_UPDATE_TEXT.startedOutside });
    expect(outcomeIn(outcomes.read())).toMatchObject({ status: SELF_UPDATE_STATUS.failed, settled: true });

    outcomes.write({ ...same, startedAt: 3, dataRestored: false });
    expect(outcomeIn(outcomes.read())!.settled).toBe(false);
  });

  it("takes a real rollback end to end: the answered job is waiting again, and the fence closes it", async () => {
    await report();
    const job = await askRestart("paperless");
    // The helper's copy, taken while the job is still waiting for its host.
    const files = new SelfUpdateDatabaseFiles(data);
    const snapshot = await files.snapshot();

    // The replacement collects the job, the host carries it out, and its answer is recorded; then the schema moves on.
    await collected();
    await controlPlane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobResult, { jobId: job.id }),
      payload: { succeeded: true, outcome: "Restarted paperless.", output: null },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(jobNow(job.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: "Restarted paperless." });
    const sqlite = controlPlane.services.databaseHandle.sqlite;
    sqlite.pragma(`user_version = ${(sqlite.pragma("user_version", { simple: true }) as number) + 1}`);
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    controlPlane.services.databaseHandle.close();

    // Health fails: the helper puts the database back, having written the fence first.
    expect(files.restoreIfNeeded(snapshot)).toBe(true);
    wentBack();

    const handle = new DatabaseHandle(join(data, DATABASE_FILE_NAME));
    try {
      const restored = handle.database
        .select()
        .from(jobs)
        .all()
        .find((row) => row.id === job.id)!;
      // Without the fence this row is live again: the host would be asked to restart paperless a second time.
      expect(restored).toMatchObject({ status: JOB_STATUS.pending, outcome: null });

      expect(await settleSelfUpdateRollback(handle, outcomes, new AuditLog(handle), 10)).toEqual({
        cancelledIncidents: 0,
      });

      expect(
        handle.database
          .select()
          .from(jobs)
          .all()
          .find((row) => row.id === job.id),
      ).toMatchObject({
        status: JOB_STATUS.expired,
        outcome: JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK,
      });
    } finally {
      handle.close();
    }
  });

  // FIX-237: an update is known by its attempt, and what it closed is on record in the database it closed it in.
  describe("each attempt, settled once and only once", () => {
    const FIRST = "11111111-1111-4111-8111-111111111111";
    const SECOND = "22222222-2222-4222-8222-222222222222";
    const receipts = () =>
      controlPlane.services.databaseHandle.database
        .select()
        .from(auditEvents)
        .all()
        .filter(({ action }) => action === AUDIT_ACTIONS.selfUpdateRollbackSettled)
        .map(({ detailsJson }) => (JSON.parse(detailsJson) as { attempt?: string }).attempt);

    it.each([
      ["with the clock gone back between them", -60_000],
      ["begun in the same millisecond", 0],
      ["with the clock gone forward", 60_000],
    ])(
      "settles a second attempt at the same image %s, though the first one's receipt is in the restored file",
      async (_when, shift) => {
        await report();
        const start = controlPlane.clock.now;
        wentBack(false, FIRST, start);
        expect(await settle()).toEqual({ cancelledIncidents: 0 });
        // The second attempt's copy was taken after the first was settled: its receipt went back with the file.
        const job = await askRestart("paperless");
        controlPlane.clock.now += shift;
        wentBack(false, SECOND, start + shift);

        expect(await settle()).toEqual({ cancelledIncidents: 0 });

        expect(jobNow(job.id)).toMatchObject({
          status: JOB_STATUS.expired,
          outcome: JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK,
        });
        expect(await collected()).toEqual([]);
        expect(receipts()).toEqual([FIRST, SECOND]);
      },
    );

    it("settles an attempt once, though a helper from before the mark wrote its record over, unmarked", async () => {
      await report();
      wentBack(false, FIRST);
      expect(await settle()).not.toBeNull();
      const after = await askRestart("paperless");
      wentBack(false, FIRST);

      expect(await settle()).toBeNull();

      expect(jobNow(after.id).status).toBe(JOB_STATUS.pending);
      expect(outcomeIn(outcomes.read())).toMatchObject({ settled: true, attempt: FIRST });
      expect(receipts()).toEqual([FIRST]);
    });

    it("closes and records together: where the receipt cannot be written, nothing is closed", async () => {
      await report();
      const job = await askRestart("paperless");
      wentBack(false, FIRST);
      const refusing = Object.create(controlPlane.services.auditLog) as AuditLog;
      refusing.record = () => {
        throw new Error("disk I/O error");
      };

      await expect(
        settleSelfUpdateRollback(
          controlPlane.services.databaseHandle,
          outcomes,
          refusing,
          controlPlane.clock.now,
          QUICK_READS,
        ),
      ).rejects.toThrow("disk I/O error");

      expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);
      expect(outcomeIn(outcomes.read())).toMatchObject({ settled: false });
      expect(receipts()).toEqual([]);
    });

    it("settles once where the mark on the record is lost, and leaves what came after alone", async () => {
      class LostMark extends SelfUpdateOutcomeFile {
        override write(...given: Parameters<SelfUpdateOutcomeFile["write"]>) {
          if (given[1]?.settled === true) throw new Error("ENOSPC: no space left on device");
          super.write(...given);
        }
      }
      const unmarkable = new LostMark(data);
      await report();
      const job = await askRestart("paperless");
      wentBack(false, FIRST);

      expect(await settle(unmarkable)).toEqual({ cancelledIncidents: 0 });
      expect(jobNow(job.id).status).toBe(JOB_STATUS.expired);
      expect(outcomeIn(outcomes.read())).toMatchObject({ settled: false });

      // A later start: the record still unmarked, the receipt in the database.
      const after = await askRestart("paperless");
      expect(await settle()).toBeNull();
      expect(jobNow(after.id).status).toBe(JOB_STATUS.pending);
      expect(outcomeIn(outcomes.read())).toMatchObject({ settled: true });
      expect(receipts()).toEqual([FIRST]);
    });

    it("takes a record from before attempts were kept by its image and start, as before", async () => {
      await report();
      wentBack();
      expect(await settle()).not.toBeNull();
      const after = await askRestart("paperless");
      wentBack();
      expect(await settle()).toBeNull();
      expect(jobNow(after.id).status).toBe(JOB_STATUS.pending);
      // An attempt-named record of the same image is a new update, whatever the old receipt says.
      wentBack(false, FIRST);
      expect(await settle()).toEqual({ cancelledIncidents: 0 });
      expect(jobNow(after.id).status).toBe(JOB_STATUS.expired);
    });
  });

  // FIX-237: a record that cannot be read is not taken for no record.
  describe("a record that cannot be read when the control plane starts", () => {
    class Unreadable extends SelfUpdateOutcomeFile {
      constructor(
        directory: string,
        private failures: number,
      ) {
        super(directory);
      }
      override read() {
        if (this.failures <= 0) return super.read();
        this.failures -= 1;
        return { state: SELF_UPDATE_RECORD.unreadable, reason: SELF_UPDATE_UNREADABLE.notJson } as const;
      }
    }

    it("is read again, and a read error once over a valid record settles as the record says", async () => {
      await report();
      const job = await askRestart("paperless");
      wentBack(false, "33333333-3333-4333-8333-333333333333");

      expect(await settle(new Unreadable(data, 1))).toEqual({ cancelledIncidents: 0 });

      expect(jobNow(job.id).status).toBe(JOB_STATUS.expired);
      expect(controlPlane.services.dispatchHold.held).toBe(false);
    });

    it("leaves new work alone when, read again, it says there is nothing to settle", async () => {
      await report();
      wentBack(true, "44444444-4444-4444-8444-444444444444");
      const job = await askRestart("paperless");

      expect(await settle(new Unreadable(data, 2))).toBeNull();

      expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);
      expect(await collected()).toEqual([job.id]);
    });

    it("hands nothing out while it still cannot be read, and lets go once it reads with nothing to settle", async () => {
      await report();
      const job = await askRestart("paperless");
      const unreadable = new Unreadable(data, Number.POSITIVE_INFINITY);

      const settlement = await settle(unreadable);
      expect(settlement).toEqual({ heldFor: SELF_UPDATE_UNREADABLE.notJson });
      controlPlane.services.dispatchHold.hold(SELF_UPDATE_UNREADABLE.notJson);

      expect(await collected()).toEqual([]);
      expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);
      const hold = controlPlane.services.dispatchHold;
      const handle = controlPlane.services.databaseHandle;
      expect(hold.recheck(handle, unreadable)).toEqual({ released: false, restart: false });
      // Read again, it says the database went back: that waits for a start of its own, and nothing is handed out.
      wentBack(false, "55555555-5555-4555-8555-555555555555");
      expect(hold.recheck(handle, outcomes)).toEqual({ released: false, restart: true });
      expect(await collected()).toEqual([]);
      // Settled, as the next start does: then it lets go, and the work asked for meanwhile goes out.
      wentBack(true, "55555555-5555-4555-8555-555555555555");
      expect(hold.recheck(handle, outcomes)).toEqual({ released: true, restart: false });
      expect(await collected()).toEqual([job.id]);
    });

    it("lets go at once where the record is gone, or says nothing went back", async () => {
      const hold = controlPlane.services.dispatchHold;
      const handle = controlPlane.services.databaseHandle;
      hold.hold(SELF_UPDATE_UNREADABLE.notJson);
      expect(hold.recheck(handle, outcomes)).toEqual({ released: true, restart: false });
      hold.hold(SELF_UPDATE_UNREADABLE.notJson);
      outcomes.write({
        status: SELF_UPDATE_STATUS.failed,
        from: OLD_IMAGE,
        to: NEW_IMAGE,
        reference: "autoheal:local",
        startedAt: 1,
        finishedAt: 2,
        message: SELF_UPDATE_TEXT.notHealthy,
        recovery: null,
      });
      expect(hold.recheck(handle, outcomes)).toEqual({ released: true, restart: false });
    });

    it("holds back no work for a clean absence, an update that did not touch the database, or a broken file beside a sound record", async () => {
      await report();
      const job = await askRestart("paperless");
      expect(await settle()).toBeNull();
      wentBack(true, "66666666-6666-4666-8666-666666666666");
      writeFileSync(join(data, `${SELF_UPDATE.outcomeFile}.next`), "{ cut off");

      expect(await settle()).toBeNull();

      expect(jobNow(job.id).status).toBe(JOB_STATUS.pending);
      expect(await collected()).toEqual([job.id]);
    });
  });
});
