import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runnerTokenOf, startTestControlPlane, type TestControlPlane } from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith, hostHealth } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ERRORS, API_ROUTES, type AssignableView, type EnrolledHostView } from "../../shared/api.js";
import type { BackupJobDetails } from "../../shared/container-backups.js";
import {
  AGENT_AUTOHEAL,
  CONTAINER_BACKUP_ANSWER_MILLISECONDS,
  HOST_KIND,
  HOST_PACKAGE_ANSWER_MILLISECONDS,
  JOB_ACTION,
  JOB_ANSWER_MILLISECONDS,
  JOB_EXPIRY_MILLISECONDS,
  JOB_NO_ANSWER,
  JOB_OUTCOMES,
  JOB_REBOOTED,
  JOB_STATUS,
  LIVE_EVENT,
  MILLISECONDS_PER_MINUTE,
  TASK_ACTIVITY,
  type JobAction,
} from "../../shared/constants.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import { hosts, jobs } from "../database/schema.js";
import type { TaskAuthor } from "../tasks/tasks-service.js";
import type { JobsService } from "./jobs-service.js";

const AUTOHEAL: TaskAuthor = { kind: "agent", agent: AGENT_AUTOHEAL };
const RESTARTED = { succeeded: true, outcome: "Restarted.", output: null };
// Only what the job keeps: the runner never sees this one.
const BACKUP = { backup: {} as BackupJobDetails };
// The host as its runner reports it: what a case changes nothing about.
const DOCKER_THERE = { docker: true };
const FIRST_BACKUP = "20261201T020000Z-paperless";
const SECOND_BACKUP = "20261208T020000Z-paperless";
// The registry digests of two images a person said yes to, one after the other.
const SAID_YES_TO = `sha256:${"a".repeat(64)}`;
const SAID_YES_TO_LATER = `sha256:${"b".repeat(64)}`;
// What a review of an update's scope leaves with it, and what another review would.
const REVIEWED = "c".repeat(64);
const REVIEWED_OTHERWISE = "d".repeat(64);
// How an action is to be done, beyond its container and its name; and how where nothing is asked of it.
interface Terms {
  undoIfUnhealthy: boolean;
  expectedDigest: string | null;
  packages: string[];
}
const PLAIN: Terms = { undoIfUnhealthy: false, expectedDigest: null, packages: [] };
// What a backup or a restore is asked to do, under the key each request makes anew.
const backupOf =
  (restoreId: string | null, include: string[] = []) =>
  (): { backup: BackupJobDetails } => ({
    backup: {
      target: { container: "paperless", stack: null },
      directory: "/mnt/storage/backups",
      copyDirectory: null,
      include,
      key: { recipient: `age1${randomUUID()}`, sealedKey: randomUUID() },
      restoreId,
      hostId: null,
    },
  });

describe("the jobs service's own rules", () => {
  let controlPlane: TestControlPlane;
  let hostId: string;
  let service: JobsService;
  // The one who signs in, asking for something by hand.
  let person: Extract<TaskAuthor, { kind: "user" }>;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    const admin = (await fullySignedInAdmin(controlPlane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
    hostId = enrolled.host.id;
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({ dryRun: false, containers: [containerSnapshot({ name: "paperless" })] }),
      headers: { authorization: `Bearer ${runnerTokenOf(enrolled)}` },
    });
    expect(response.statusCode).toBe(200);
    service = controlPlane.services.jobsService;
    const userId = (await admin.get(API_ROUTES.assignees)).json<AssignableView>().users[0]!.id;
    person = { kind: "user", actor: { userId, username: "admin", ip: "127.0.0.1", requestId: "test" } };
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const database = () => controlPlane.services.databaseHandle.database;
  const host = () => database().select().from(hosts).where(eq(hosts.id, hostId)).get()!;
  const changeHost = (change: Partial<typeof hosts.$inferInsert>) =>
    database().update(hosts).set(change).where(eq(hosts.id, hostId)).run();
  const later = (milliseconds: number) => {
    controlPlane.clock.now += milliseconds;
  };
  const ask = (action: JobAction, containerName = "paperless", details = {}) =>
    service.request(AUTOHEAL, hostId, containerName, action, null, details);
  const askAs = (author: TaskAuthor, action: JobAction) => service.request(author, hostId, "paperless", action, null);
  const statusOf = (jobId: string) => service.view(jobId).status;
  const refusedWith = (code: string) => expect.objectContaining({ code });
  // How each waiting action is to be done, as its runner is told when it collects them.
  const sentToRunner = () =>
    new Map(
      service.take(host()).map((sent) => {
        const { undoIfUnhealthy, expectedDigest, packages } = { ...PLAIN, ...(sent as Partial<Terms>) };
        return [sent.id, { undoIfUnhealthy, expectedDigest, packages }];
      }),
    );
  // In no order of its own: the database gives them as it finds them.
  const everyJob = () =>
    database()
      .select({ id: jobs.id })
      .from(jobs)
      .all()
      .map(({ id }) => id)
      .toSorted();

  it("keeps an action nobody collected open until the moment it expires, and ends it then", () => {
    const job = ask(JOB_ACTION.restart);
    later(JOB_EXPIRY_MILLISECONDS - 1);
    service.expireStale();
    expect(statusOf(job.id)).toBe(JOB_STATUS.pending);
    later(1);
    service.expireStale();
    expect(statusOf(job.id)).toBe(JOB_STATUS.expired);
  });

  it.each([
    [JOB_ACTION.restart, "paperless", {}, JOB_ANSWER_MILLISECONDS],
    [JOB_ACTION.checkPackages, "", {}, HOST_PACKAGE_ANSWER_MILLISECONDS],
    [JOB_ACTION.backupContainer, "paperless", BACKUP, CONTAINER_BACKUP_ANSWER_MILLISECONDS],
  ])("gives a delivered %s its own time to answer, then fails it as never answered", (action, name, details, wait) => {
    const job = ask(action, name, details);
    // As its runner collected it.
    database()
      .update(jobs)
      .set({ status: JOB_STATUS.delivered, deliveredAt: controlPlane.clock.now })
      .where(eq(jobs.id, job.id))
      .run();
    later(wait - 1);
    service.expireStale();
    expect(statusOf(job.id)).toBe(JOB_STATUS.delivered);
    later(1);
    service.expireStale();
    expect(service.view(job.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: JOB_NO_ANSWER });
  });

  it("still takes the answer of an action it had given up on, once", () => {
    const job = ask(JOB_ACTION.restart);
    service.take(host());
    later(JOB_ANSWER_MILLISECONDS);
    service.expireStale();
    expect(statusOf(job.id)).toBe(JOB_STATUS.failed);
    service.complete(host(), job.id, RESTARTED);
    expect(service.view(job.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: RESTARTED.outcome });
    expect(() => service.complete(host(), job.id, RESTARTED)).toThrow(refusedWith(API_ERRORS.jobNotFound));
  });

  it("hands a runner back from a long silence nothing it should have collected long before", () => {
    const stale = ask(JOB_ACTION.restart);
    later(JOB_EXPIRY_MILLISECONDS);
    expect(service.take(host())).toEqual([]);
    expect(statusOf(stale.id)).toBe(JOB_STATUS.expired);
    const fresh = ask(JOB_ACTION.restart);
    expect(service.take(host()).map(({ id }) => id)).toEqual([fresh.id]);
    expect(service.take(host())).toEqual([]);
  });

  it("returns the same action while it is on its way, and sends a new one once it ended", () => {
    const first = ask(JOB_ACTION.restart);
    expect(ask(JOB_ACTION.restart).id).toBe(first.id);
    service.take(host());
    expect(ask(JOB_ACTION.restart).id).toBe(first.id);
    service.complete(host(), first.id, RESTARTED);
    expect(ask(JOB_ACTION.restart).id).not.toBe(first.id);
  });

  it.each([
    ["a restore of another backup", JOB_ACTION.restoreContainer, backupOf(FIRST_BACKUP), backupOf(SECOND_BACKUP)],
    ["a backup with more to keep", JOB_ACTION.backupContainer, backupOf(null), backupOf(null, ["/data/cache"])],
  ])("sends %s as an action of its own, and the same one asked twice only once", (_case, action, first, other) => {
    const waiting = ask(action, "paperless", first());
    expect(ask(action, "paperless", first()).id).toBe(waiting.id);
    const second = ask(action, "paperless", other());
    expect(second.id).not.toBe(waiting.id);
    expect(ask(action, "paperless", other()).id).toBe(second.id);
  });

  it.each<[string, JobAction, string, Partial<Terms>, Partial<Terms>]>([
    [
      "an update to undo when it does not hold, after a plain one",
      JOB_ACTION.update,
      "paperless",
      {},
      { undoIfUnhealthy: true },
    ],
    [
      "a plain update, after one to undo when it does not hold",
      JOB_ACTION.update,
      "paperless",
      { undoIfUnhealthy: true },
      {},
    ],
    [
      "an update to the one image said yes to, after a plain one",
      JOB_ACTION.update,
      "paperless",
      {},
      { expectedDigest: SAID_YES_TO },
    ],
    [
      "a plain update, after one to the one image said yes to",
      JOB_ACTION.update,
      "paperless",
      { expectedDigest: SAID_YES_TO },
      {},
    ],
    [
      "an update to another image said yes to",
      JOB_ACTION.update,
      "paperless",
      { expectedDigest: SAID_YES_TO },
      { expectedDigest: SAID_YES_TO_LATER },
    ],
    ["an upgrade of other packages", JOB_ACTION.upgradePackages, "", { packages: ["curl"] }, { packages: ["openssl"] }],
  ])("sends %s as an action of its own, each done as it was asked for", (_case, action, name, first, other) => {
    const waiting = ask(action, name, first);
    expect(ask(action, name, first).id).toBe(waiting.id);
    const second = ask(action, name, other);
    expect(second.id).not.toBe(waiting.id);
    expect(ask(action, name, other).id).toBe(second.id);
    const sent = sentToRunner();
    expect(sent.get(waiting.id)).toEqual({ ...PLAIN, ...first });
    expect(sent.get(second.id)).toEqual({ ...PLAIN, ...other });
  });

  it.each([
    ["with another review than the one on its way has", { expectedResourcesFingerprint: REVIEWED_OTHERWISE }],
    ["with no review, as the one on its way", {}],
  ])("returns a reviewed update on its way only for the same review: one %s is refused", (_case, onItsWay) => {
    const waiting = ask(JOB_ACTION.update, "paperless", onItsWay);
    const reviewed = { expectedResourcesFingerprint: REVIEWED };
    expect(() => ask(JOB_ACTION.update, "paperless", reviewed)).toThrow(refusedWith(API_ERRORS.topologyPreviewExpired));
    expect(everyJob()).toEqual([waiting.id]);
  });

  it("refuses a reviewed update while others are on their way, however they and it are to be done", () => {
    const waiting = [ask(JOB_ACTION.update), ask(JOB_ACTION.update, "paperless", { expectedDigest: SAID_YES_TO })];
    const reviewed = { expectedResourcesFingerprint: REVIEWED, undoIfUnhealthy: true };
    expect(() => ask(JOB_ACTION.update, "paperless", reviewed)).toThrow(refusedWith(API_ERRORS.topologyPreviewExpired));
    expect(everyJob()).toEqual([...new Set(waiting.map(({ id }) => id))].toSorted());
  });

  it("refuses a plain update while a rollout's is on its way, and returns a reviewed one for the same asked plainly", () => {
    const reviewed = ask(JOB_ACTION.update, "paperless", { expectedResourcesFingerprint: REVIEWED });
    expect(ask(JOB_ACTION.update).id).toBe(reviewed.id);
    // As a rollout leaves its job: what it is does not matter here, only that there is one.
    database().update(jobs).set({ rolloutJson: "{}" }).where(eq(jobs.id, reviewed.id)).run();
    expect(() => ask(JOB_ACTION.update)).toThrow(refusedWith(API_ERRORS.topologyPreviewExpired));
    expect(everyJob()).toEqual([reviewed.id]);
  });

  it.each([
    ["a person's own update, while Autoheal's is on its way", false],
    ["Autoheal's update, while a person's own is on its way", true],
  ])("sends %s as an update of its own, each done as its asker may", (_case, personFirst) => {
    const [first, other] = personFirst ? [person, AUTOHEAL] : [AUTOHEAL, person];
    const waiting = askAs(first, JOB_ACTION.update);
    const second = askAs(other, JOB_ACTION.update);
    expect(second.id).not.toBe(waiting.id);
    expect(askAs(first, JOB_ACTION.update).id).toBe(waiting.id);
    expect(askAs(other, JOB_ACTION.update).id).toBe(second.id);

    const sent = new Map(service.take(host()).map((job) => [job.id, job]));
    const [persons, autoheals] = personFirst ? [waiting, second] : [second, waiting];
    // A person's own goes ahead though its data cannot be copied first, and waits for no maintenance to end.
    expect(sent.get(persons.id)).toMatchObject({ allowWithoutCheckpoint: true });
    expect(sent.get(persons.id)).not.toHaveProperty("automatic");
    expect(sent.get(autoheals.id)).toMatchObject({ automatic: true });
    expect(sent.get(autoheals.id)).not.toHaveProperty("allowWithoutCheckpoint");
  });

  it.each([JOB_ACTION.recreate, JOB_ACTION.rollBack])(
    "returns a %s on its way to another asker too: only an update is done otherwise for a person",
    (action) => {
      const waiting = askAs(AUTOHEAL, action);
      expect(askAs(person, action).id).toBe(waiting.id);
      expect(everyJob()).toEqual([waiting.id]);
    },
  );

  it("tells of an action's end once when it gives up on it, and once more when its answer comes after all", () => {
    const heard: boolean[] = [];
    service.onFinished((_job, succeeded) => heard.push(succeeded));
    const job = ask(JOB_ACTION.restart);
    service.take(host());
    later(JOB_ANSWER_MILLISECONDS);
    service.expireStale();
    service.expireStale();
    expect(heard).toEqual([false]);
    service.complete(host(), job.id, RESTARTED);
    expect(() => service.complete(host(), job.id, RESTARTED)).toThrow(refusedWith(API_ERRORS.jobNotFound));
    expect(heard).toEqual([false, true]);
  });

  describe("a reboot its runner, up again, could only call cut short by its restart", () => {
    const CUT_SHORT = { succeeded: false, outcome: JOB_OUTCOMES.interruptedByRestart, output: null };
    // As a kernel writes them: one per boot.
    const BOOT = "8c2f3c1e-5b7a-4d36-9e0f-1a2b3c4d5e6f";
    const NEXT_BOOT = "1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a";
    const UP_A_DAY_SECONDS = 86_400;
    const JUST_BOOTED_SECONDS = 20;
    // How long a report can be in coming, and the uptime it then carries: by them, its boot began after the word.
    const SLOW_REPORT_MILLISECONDS = 10_000;
    const UP_SINCE_ITS_REPORT_WAS_READ_SECONDS = 4;
    // What a report leaves with the host: the boot it is on, and how long it has been up.
    const hostSays = (bootId: string, uptimeSeconds: number) =>
      changeHost({
        healthJson: JSON.stringify(hostHealth({ bootId, uptimeSeconds })),
        lastHeartbeatAt: controlPlane.clock.now,
        healthAt: controlPlane.clock.now,
      });
    // A report as the runner's route takes it: recorded, then noted with the host as it was before.
    const hostReports = (bootId: string, uptimeSeconds: number) => {
      const asItWas = host();
      hostSays(bootId, uptimeSeconds);
      service.noteBoot(asItWas);
    };
    // On the boot the host had for a day.
    const handedOver = (taskId: string | null = null) => {
      hostSays(BOOT, UP_A_DAY_SECONDS);
      const reboot = service.request(person, hostId, "", JOB_ACTION.reboot, taskId);
      service.take(host());
      return reboot;
    };
    // A minute on, its runner is back and says so before the host does.
    const cutShort = (taskId: string | null = null) => {
      const reboot = handedOver(taskId);
      later(MILLISECONDS_PER_MINUTE);
      service.complete(host(), reboot.id, CUT_SHORT);
      return reboot;
    };

    it("is told of to nobody until its host reports, and then once, as done, where that shows another boot", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = handedOver();
      // From here on: what its runner's word alone has the pages told.
      const shown = vi.spyOn(controlPlane.services.live, "publish");
      later(MILLISECONDS_PER_MINUTE);
      service.complete(host(), reboot.id, CUT_SHORT);
      expect(heard).toEqual([]);
      // They read the job again all the same: it is no longer on its way.
      expect(shown).toHaveBeenCalledWith({ kind: LIVE_EVENT.job, hostId, jobId: reboot.id });
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });

      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(heard).toEqual([true]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: JOB_REBOOTED(1) });
    });

    it("is told of once, as failed, where its host reports from the boot it had, whatever it reports later", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = cutShort();
      hostReports(BOOT, UP_A_DAY_SECONDS + 60);
      hostReports(BOOT, UP_A_DAY_SECONDS + 60);
      expect(heard).toEqual([false]);

      // Restarted for a reason of its own, half an hour on: another restart than the one its runner spoke of.
      later(30 * MILLISECONDS_PER_MINUTE);
      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(heard).toEqual([false]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });
    });

    it("is left as it is by a report that could not read the host, and decided by the next that can", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = cutShort();
      service.noteBoot(host());
      expect(heard).toEqual([]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });

      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(heard).toEqual([true]);
    });

    it("is told of at once where it is a container's job: only a host going down has a boot to ask", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      hostSays(BOOT, UP_A_DAY_SECONDS);
      const restart = ask(JOB_ACTION.restart);
      service.take(host());
      later(MILLISECONDS_PER_MINUTE);
      service.complete(host(), restart.id, CUT_SHORT);
      expect(heard).toEqual([false]);
    });

    it("is done by the boot its host's first report since shows, though by its uptime that boot began later", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = cutShort();
      later(SLOW_REPORT_MILLISECONDS);
      hostReports(NEXT_BOOT, UP_SINCE_ITS_REPORT_WAS_READ_SECONDS);
      expect(heard).toEqual([true]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: JOB_REBOOTED(1) });
    });

    it("is still done where that first report was never noted, by a boot known to have begun before the word", () => {
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = cutShort();
      hostSays(NEXT_BOOT, JUST_BOOTED_SECONDS);
      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(heard).toEqual([true]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: JOB_REBOOTED(1) });
    });

    it("stays refused where its runner said why the host would not go down, whatever boot the host shows", () => {
      const refused = { succeeded: false, outcome: "A backup is running on this host.", output: null };
      const heard: boolean[] = [];
      service.onFinished((_job, succeeded) => heard.push(succeeded));
      const reboot = handedOver();
      later(MILLISECONDS_PER_MINUTE);
      service.complete(host(), reboot.id, refused);
      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(heard).toEqual([false]);
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: refused.outcome });
    });

    it("is done after all where it had been given up on first, its host that long in coming back", () => {
      const reboot = handedOver();
      later(HOST_PACKAGE_ANSWER_MILLISECONDS);
      service.expireStale();
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: JOB_NO_ANSWER });

      later(MILLISECONDS_PER_MINUTE);
      service.complete(host(), reboot.id, CUT_SHORT);
      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      const minutes = (HOST_PACKAGE_ANSWER_MILLISECONDS + MILLISECONDS_PER_MINUTE) / MILLISECONDS_PER_MINUTE;
      expect(service.view(reboot.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: JOB_REBOOTED(minutes) });
    });

    it("adds what the boot showed to its task, and takes nothing of the task from whoever works on it since", () => {
      const tasks = controlPlane.services.tasksService;
      const task = tasks.create(person.actor, { title: "Restart Alder" });
      cutShort(task.id);
      tasks.checkout(task.id, "work begun since");
      const before = tasks.detail(task.id);
      const known = new Set(before.activity.map(({ id }) => id));

      hostReports(NEXT_BOOT, JUST_BOOTED_SECONDS);
      const { status, checkedOut, activity } = tasks.detail(task.id);
      expect({ status, checkedOut }).toEqual({ status: before.status, checkedOut: true });
      expect(activity.filter(({ id }) => !known.has(id)).map(({ kind }) => kind)).toEqual([TASK_ACTIVITY.jobFinished]);
    });
  });

  it.each([
    ["a container the host does not have", JOB_ACTION.restart, "nextcloud", DOCKER_THERE, API_ERRORS.containerNotFound],
    [
      "a container action where Docker is gone",
      JOB_ACTION.restart,
      "paperless",
      { docker: false },
      API_ERRORS.hostHasNoDocker,
    ],
    ["images the host never reported unused", JOB_ACTION.removeImages, "", DOCKER_THERE, API_ERRORS.imageNotFound],
    [
      "a runner update on a host reached over SSH",
      JOB_ACTION.updateRunner,
      "",
      { kind: HOST_KIND.ssh },
      API_ERRORS.runnerUpdateNotHere,
    ],
  ] as const)("refuses up front what its runner would refuse: %s", (_case, action, name, hostChange, code) => {
    changeHost(hostChange);
    const images = action === JOB_ACTION.removeImages ? { images: [`sha256:${"a".repeat(64)}`] } : {};
    expect(() => ask(action, name, images)).toThrow(refusedWith(code));
    expect(database().select().from(jobs).all()).toEqual([]);
  });

  it("still takes package actions on a host where Docker is gone", () => {
    changeHost({ docker: false });
    expect(ask(JOB_ACTION.checkPackages, "").status).toBe(JOB_STATUS.pending);
  });
});
