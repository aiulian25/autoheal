import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeDockerEngine, containerIdOf } from "../../../test/fakes/fake-docker-engine.js";
import { startTestControlPlane, type TestClient, type TestControlPlane } from "../../../test/support/control-plane.js";
import { runningContainer } from "../../../test/support/embedded-ssh-host.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { DockerClient } from "../../runner/docker-client.js";
import { API_ERRORS, API_ROUTES, type AssignableView } from "../../shared/api.js";
import {
  AUDIT_ACTIONS,
  DATABASE_FILE_NAME,
  SELF_UPDATE,
  SELF_UPDATE_PHASE,
  SELF_UPDATE_RECORD,
  SELF_UPDATE_STATUS,
  SELF_UPDATE_TEXT,
  SELF_UPDATE_UNREADABLE,
} from "../../shared/constants.js";
import type { Actor } from "../audit/audit-log.js";
import { outcomeIn, SelfUpdateOutcomeFile } from "./self-update-outcome.js";
import { SelfUpdateService } from "./self-update-service.js";

const NAME = "autoheal-control-plane";
const REFERENCE = "autoheal:local";
const OLD_IMAGE = `sha256:${"1".repeat(64)}`;
const NEW_IMAGE = `sha256:${"2".repeat(64)}`;
const SOCKET_GROUP = 998;
const DATA_VOLUME = "autoheal_data";
const SOCKET = { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" };
const DATA = { Type: "volume", Name: DATA_VOLUME, Destination: "/data" };

describe("Autoheal updating itself, from the dashboard", () => {
  let engine: FakeDockerEngine;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let actor: Actor;
  let data: string;
  let outcomes: SelfUpdateOutcomeFile;

  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    engine.add(
      runningContainer(NAME, {
        Id: containerIdOf(NAME),
        Image: OLD_IMAGE,
        Mounts: [SOCKET, DATA],
        Config: { Image: OLD_IMAGE, Tty: false, Env: [] },
      }),
    );
    engine.imageIds.set(REFERENCE, NEW_IMAGE);
    engine.imageLabels.set(NEW_IMAGE, {});
    controlPlane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const adminId = (await admin.get(API_ROUTES.assignees)).json<AssignableView>().users[0]!.id;
    actor = { userId: adminId, username: "admin", ip: "127.0.0.1", requestId: "test" };
    data = mkdtempSync(join(tmpdir(), "autoheal-self-update-"));
    outcomes = new SelfUpdateOutcomeFile(data);
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await engine.close();
    rmSync(data, { recursive: true, force: true });
  });

  // Holds its first pull until told, as a slow registry does; what it does there stands in for the world moving on.
  class PausedDocker extends DockerClient {
    private paused = true;
    private release = () => {};
    private arrived = () => {};
    readonly reached = new Promise<void>((resolve) => {
      this.arrived = resolve;
    });
    readonly resume = () => this.release();

    override async pull(reference: string) {
      if (!this.paused) return super.pull(reference);
      this.paused = false;
      const released = new Promise<void>((resolve) => {
        this.release = resolve;
      });
      this.arrived();
      await released;
      return super.pull(reference);
    }
  }
  const pausedDocker = () => new PausedDocker(engine.socketPath);
  const helperRemovals = () => engine.removals.filter((name) => name.startsWith(SELF_UPDATE.helperName));
  const helperCreations = () => engine.creations.filter(({ name }) => name === SELF_UPDATE.helperName);
  const stoppedHelper = (Status: string) => {
    const helper = runningContainer(SELF_UPDATE.helperName);
    return { ...helper, State: { ...helper.State, Status, Running: false } };
  };

  const service = (docker: DockerClient | null = new DockerClient(engine.socketPath)) =>
    new SelfUpdateService({
      docker,
      reference: REFERENCE,
      outcomes,
      auditLog: controlPlane.services.auditLog,
      clock: () => controlPlane.clock.now,
      ownContainer: containerIdOf(NAME),
      socketGroup: () => SOCKET_GROUP,
    });
  const audit = async () => JSON.stringify((await admin.get(API_ROUTES.audit)).json());
  const stored = () => outcomeIn(outcomes.read());

  describe("which image an update looks for", () => {
    const COMPOSE_TAG = "ghcr.io/example/autoheal:latest";
    const running = (config: object) => {
      engine.containers.get(NAME)!.Config = { Image: OLD_IMAGE, Tty: false, Env: [], ...config } as never;
    };

    it("is the tag its compose file names, so that tag does not stay behind on the old image", async () => {
      running({ Image: COMPOSE_TAG });
      engine.imageIds.set(COMPOSE_TAG, NEW_IMAGE);
      const view = await service().start(actor);
      expect(engine.pulls).toContain(COMPOSE_TAG);
      expect(engine.pulls).not.toContain(REFERENCE);
      expect(view.reference).toBe(COMPOSE_TAG);
      const helper = engine.creations.find(({ name }) => name === SELF_UPDATE.helperName)!.specification;
      expect(helper).toMatchObject({
        Cmd: ["self-update", containerIdOf(NAME), NEW_IMAGE, COMPOSE_TAG],
        Healthcheck: { Test: ["NONE"] },
      });
    });

    it("is the name the last update noted, where that update left it running by image id", async () => {
      running({ Labels: { [SELF_UPDATE.referenceLabel]: COMPOSE_TAG } });
      engine.imageIds.set(COMPOSE_TAG, NEW_IMAGE);
      expect((await service().view()).reference).toBe(COMPOSE_TAG);
    });

    it("is AUTOHEAL_IMAGE where the container says nothing", async () => {
      expect((await service().view()).reference).toBe(REFERENCE);
    });
  });

  it("names each update it asks for with an attempt of its own, in the record the helper starts from", async () => {
    await service().start(actor);
    const first = outcomeIn(outcomes.read())!.attempt;
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    engine.containers.delete(SELF_UPDATE.helperName);
    outcomes.write({ ...outcomeIn(outcomes.read())!, status: SELF_UPDATE_STATUS.failed, recovery: null });

    await service().start(actor);

    const second = outcomeIn(outcomes.read())!.attempt;
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });

  it("starts a helper of the new image with the socket and the data volume alone, and says it is updating", async () => {
    const view = await service().start(actor);
    const helper = engine.creations.find(({ name }) => name === SELF_UPDATE.helperName)!.specification;
    expect(helper).toMatchObject({
      Image: NEW_IMAGE,
      Cmd: ["self-update", containerIdOf(NAME), NEW_IMAGE, REFERENCE],
      Env: ["DATA_DIRECTORY=/data"],
      User: SELF_UPDATE.user,
      HostConfig: {
        AutoRemove: true,
        Binds: ["/var/run/docker.sock:/var/run/docker.sock", `${DATA_VOLUME}:/data`],
        GroupAdd: [String(SOCKET_GROUP)],
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        NetworkMode: "none",
      },
    });
    expect(engine.containers.get(SELF_UPDATE.helperName)!.State.Running).toBe(true);
    expect(view).toMatchObject({
      unavailable: null,
      runningImage: OLD_IMAGE,
      reference: REFERENCE,
      last: { status: SELF_UPDATE_STATUS.updating, from: OLD_IMAGE, to: NEW_IMAGE },
    });
    expect(await audit()).toContain(AUDIT_ACTIONS.selfUpdateStarted);
  });

  it("refuses an unsigned image where the admin asks for a signed one for Autoheal's, and starts no helper", async () => {
    const signedOnly = new SelfUpdateService({
      docker: new DockerClient(engine.socketPath),
      reference: REFERENCE,
      outcomes,
      auditLog: controlPlane.services.auditLog,
      clock: () => controlPlane.clock.now,
      ownContainer: containerIdOf(NAME),
      socketGroup: () => SOCKET_GROUP,
      provenance: {
        policy: () => ({
          revision: 1,
          publishers: [],
          required: [{ registry: "docker.io", repository: "library/autoheal", publishers: [] }],
        }),
        read: async () => {
          throw new Error("not signed");
        },
      },
    });

    await expect(signedOnly.start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateUnsigned });
    expect(helperCreations()).toEqual([]);
  });

  describe("when its registry does not answer", () => {
    const REGISTRY_TAG = "ghcr.io/example/autoheal:latest";
    const REGISTRY_DIGEST = `ghcr.io/example/autoheal@sha256:${"3".repeat(64)}`;
    beforeEach(() => {
      engine.containers.get(NAME)!.Config = { Image: REGISTRY_TAG, Tty: false, Env: [] } as never;
      engine.unreachableRegistries.add(REGISTRY_TAG);
    });

    it.each([
      ["the image it runs", OLD_IMAGE],
      ["another it pulled before", NEW_IMAGE],
    ])("says so, rather than calling %s the newest or updating to it", async (_what, cached) => {
      engine.imageIds.set(REGISTRY_TAG, cached);
      engine.imageLabels.set(cached, {});
      engine.imageDigests.set(cached, [REGISTRY_DIGEST]);
      await expect(service().start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRegistryUnreachable });
      expect(helperCreations()).toEqual([]);
    });

    it("still updates to an image built here, which no registry has", async () => {
      engine.imageIds.set(REGISTRY_TAG, NEW_IMAGE);
      engine.imageLabels.set(NEW_IMAGE, {});
      await service().start(actor);
      expect(helperCreations()).toHaveLength(1);
    });
  });

  it("refuses when it already runs that image, when an update is going on, and without the Docker socket", async () => {
    engine.imageIds.set(REFERENCE, OLD_IMAGE);
    engine.imageLabels.set(OLD_IMAGE, {});
    await expect(service().start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateNewest });

    engine.imageIds.set(REFERENCE, NEW_IMAGE);
    engine.add(runningContainer(SELF_UPDATE.helperName));
    await expect(service().start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRunning });

    await expect(service(null).start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateUnavailable });
    expect(await service(null).view()).toMatchObject({ unavailable: SELF_UPDATE_TEXT.noSocket, runningImage: null });
    expect(engine.creations).toEqual([]);
  });

  it("finds the Docker socket where DOCKER_SOCKET_PATH puts it, and gives the helper that socket's group", async () => {
    const HOST_SOCKET = "/run/user/1000/docker.sock";
    // Mounted where the control plane's .env says, not at /var/run/docker.sock: the engine's own socket, here.
    engine.containers.get(NAME)!.Mounts = [
      { Type: "bind", Source: HOST_SOCKET, Destination: engine.socketPath, RW: true },
      DATA,
    ] as never;
    const elsewhere = new SelfUpdateService({
      docker: new DockerClient(engine.socketPath),
      reference: REFERENCE,
      outcomes,
      auditLog: controlPlane.services.auditLog,
      clock: () => controlPlane.clock.now,
      ownContainer: containerIdOf(NAME),
      socketPath: engine.socketPath,
    });
    expect((await elsewhere.view()).unavailable).toBeNull();
    await elsewhere.start(actor);
    expect(helperCreations()[0]!.specification).toMatchObject({
      HostConfig: {
        Binds: [`${HOST_SOCKET}:/var/run/docker.sock`, `${DATA_VOLUME}:/data`],
        GroupAdd: [String(statSync(engine.socketPath).gid)],
      },
    });
  });

  describe("where DATA_DIRECTORY puts its data", () => {
    const configured = (dataDirectory: string) =>
      new SelfUpdateService({
        docker: new DockerClient(engine.socketPath),
        reference: REFERENCE,
        outcomes,
        auditLog: controlPlane.services.auditLog,
        clock: () => controlPlane.clock.now,
        ownContainer: containerIdOf(NAME),
        socketGroup: () => SOCKET_GROUP,
        dataDirectory,
      });

    it("tells the helper the same directory, inside the same volume mounted where the dashboard has it", async () => {
      await configured("/data/live").start(actor);

      expect(helperCreations()[0]!.specification).toMatchObject({
        Env: ["DATA_DIRECTORY=/data/live"],
        HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", `${DATA_VOLUME}:/data`] },
      });
    });

    it("gives the helper the mount the data is on when that is not /data, and not a volume beside it", async () => {
      engine.containers.get(NAME)!.Mounts = [
        SOCKET,
        DATA,
        { Type: "bind", Source: "/mnt/storage/autoheal", Destination: "/srv/autoheal" },
        { Type: "volume", Name: "autoheal_state", Destination: "/srv/autoheal/state" },
      ] as never;

      await configured("/srv/autoheal/state/").start(actor);

      expect(helperCreations()[0]!.specification).toMatchObject({
        Env: ["DATA_DIRECTORY=/srv/autoheal/state"],
        HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", "autoheal_state:/srv/autoheal/state"] },
      });
    });

    // FIX-081: the helper reads and replaces the very files this container does, or no update starts.
    describe("and the helper must see it as this container does", () => {
      const own = () => engine.containers.get(NAME)!;
      const refusedBeforeAnythingStops = async (service: SelfUpdateService) => {
        expect((await service.view()).unavailable).toBe(SELF_UPDATE_TEXT.dataNotShareable);
        await expect(service.start(actor)).rejects.toThrow(API_ERRORS.selfUpdateUnavailable);
        expect(helperCreations()).toEqual([]);
        expect(engine.pulls).toEqual([]);
        expect(own().State.Running).toBe(true);
        expect(outcomes.read()).toEqual({ state: SELF_UPDATE_RECORD.absent });
      };

      it("gives the helper a volume's subpath as the dashboard has it, not the whole volume", async () => {
        const asMade = { Type: "volume", Source: DATA_VOLUME, Target: "/data", VolumeOptions: { Subpath: "live" } };
        own().HostConfig = { ...own().HostConfig, Mounts: [asMade] };

        await configured("/data").start(actor);

        const { HostConfig } = helperCreations()[0]!.specification as {
          HostConfig: { Binds: string[]; Mounts: unknown[] };
        };
        expect(HostConfig.Mounts).toEqual([asMade]);
        expect(HostConfig.Binds).toEqual(["/var/run/docker.sock:/var/run/docker.sock"]);
      });

      it("gives a volume mounted whole as before, however it was written down when the container was made", async () => {
        own().HostConfig = {
          ...own().HostConfig,
          Mounts: [{ Type: "volume", Source: DATA_VOLUME, Target: "/data", VolumeOptions: { NoCopy: true } }],
        };

        await configured("/data").start(actor);

        expect(helperCreations()[0]!.specification).toMatchObject({
          HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", `${DATA_VOLUME}:/data`] },
        });
        expect(helperCreations()[0]!.specification.HostConfig).not.toHaveProperty("Mounts");
      });

      it.each([
        ["its database", DATABASE_FILE_NAME],
        ["its database's journal", `${DATABASE_FILE_NAME}-wal`],
        ["the copy an update keeps of its database", SELF_UPDATE.snapshotFile],
        ["an update's own record", SELF_UPDATE.outcomeFile],
      ])("starts no update where %s is a single file mounted inside its data folder", async (_what, file) => {
        own().Mounts = [
          SOCKET,
          DATA,
          { Type: "bind", Source: `/mnt/storage/${file}`, Destination: `/data/${file}` },
        ] as never;

        await refusedBeforeAnythingStops(configured("/data"));
      });

      it("starts no update where its data folder is kept in memory", async () => {
        own().Mounts = [SOCKET, { Type: "tmpfs", Source: "", Destination: "/data" }] as never;

        await refusedBeforeAnythingStops(configured("/data"));
      });

      it("is not held back by a mount inside its data folder that the helper does not touch", async () => {
        own().Mounts = [
          SOCKET,
          DATA,
          { Type: "bind", Source: "/mnt/storage/backups", Destination: "/data/backups" },
        ] as never;
        const service = configured("/data");

        expect((await service.view()).unavailable).toBeNull();
        await service.start(actor);
        expect(helperCreations()[0]!.specification).toMatchObject({
          HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", `${DATA_VOLUME}:/data`] },
        });
      });

      it("takes the nearer of two folders, one inside the other, each with its own database", async () => {
        own().Mounts = [
          SOCKET,
          { Type: "bind", Source: "/mnt/storage/parent", Destination: "/srv/autoheal" },
          { Type: "bind", Source: "/mnt/storage/nested", Destination: "/srv/autoheal/nested" },
        ] as never;

        await configured("/srv/autoheal/nested").start(actor);
        expect(helperCreations()[0]!.specification).toMatchObject({
          Env: ["DATA_DIRECTORY=/srv/autoheal/nested"],
          HostConfig: {
            Binds: ["/var/run/docker.sock:/var/run/docker.sock", "/mnt/storage/nested:/srv/autoheal/nested"],
          },
        });
      });
    });

    it("offers no update, and starts no helper, where its data is on no mount", async () => {
      const unmounted = configured("/var/lib/autoheal");

      expect((await unmounted.view()).unavailable).toBe(SELF_UPDATE_TEXT.noOwnContainer);
      await expect(unmounted.start(actor)).rejects.toThrow();
      expect(helperCreations()).toEqual([]);
      expect(engine.containers.get(NAME)!.State.Running).toBe(true);
    });

    it("is not taken for a folder whose name only begins the same", async () => {
      expect((await configured("/database").view()).unavailable).toBe(SELF_UPDATE_TEXT.noOwnContainer);
    });
  });

  describe("admitting one update at a time", () => {
    it("refuses a second request while the first waits on its image, and never touches the helper it starts", async () => {
      const docker = pausedDocker();
      const selfUpdate = service(docker);
      const first = selfUpdate.start(actor);
      await docker.reached;

      await expect(selfUpdate.start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRunning });
      expect(helperCreations()).toEqual([]);

      docker.resume();
      await first;
      expect(helperCreations()).toHaveLength(1);
      expect(engine.containers.get(SELF_UPDATE.helperName)!.State.Running).toBe(true);
      expect((await audit()).split(AUDIT_ACTIONS.selfUpdateStarted)).toHaveLength(2);
    });

    it("refuses a request that arrives before the first has reached Docker at all", async () => {
      const selfUpdate = service();
      const [first, second] = await Promise.allSettled([selfUpdate.start(actor), selfUpdate.start(actor)]);
      expect(first.status).toBe("fulfilled");
      expect(second).toMatchObject({ status: "rejected", reason: { code: API_ERRORS.selfUpdateRunning } });
      expect(helperCreations()).toHaveLength(1);
    });

    it("leaves a helper alone that came up while it waited on the image", async () => {
      const docker = pausedDocker();
      const first = service(docker).start(actor);
      await docker.reached;
      engine.add(runningContainer(SELF_UPDATE.helperName));

      docker.resume();
      await expect(first).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRunning });
      expect(helperRemovals()).toEqual([]);
      expect(helperCreations()).toEqual([]);
      expect(engine.containers.get(SELF_UPDATE.helperName)!.State.Running).toBe(true);
    });

    it("treats a paused or restarting helper as still in hand, and clears only a finished or unstarted one", async () => {
      for (const Status of ["paused", "restarting", "removing", "dead"]) {
        engine.add(stoppedHelper(Status));
        await expect(service().start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRunning });
      }
      expect(helperRemovals()).toEqual([]);

      for (const Status of ["created", "exited"]) {
        engine.add(stoppedHelper(Status));
        await service().start(actor);
      }
      expect(helperRemovals()).toHaveLength(2);
      expect(helperCreations()).toHaveLength(2);
    });

    it("lets go after a refused admission, so the next request is not locked out", async () => {
      const selfUpdate = service();
      engine.imageIds.set(REFERENCE, OLD_IMAGE);
      engine.imageLabels.set(OLD_IMAGE, {});
      await expect(selfUpdate.start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateNewest });

      engine.imageIds.delete(REFERENCE);
      await expect(selfUpdate.start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateUnavailable });

      engine.imageIds.set(REFERENCE, NEW_IMAGE);
      await selfUpdate.start(actor);
      expect(helperCreations()).toHaveLength(1);
    });

    describe("when the helper's start is refused", () => {
      class RefusingDocker extends DockerClient {
        constructor(
          socketPath: string,
          private readonly afterwards: () => void = () => {},
        ) {
          super(socketPath);
        }

        override async start(reference: string) {
          if (reference !== SELF_UPDATE.helperName) return super.start(reference);
          this.afterwards();
          throw new Error("no such device");
        }
      }

      it("records that it failed, clears the helper, and lets the next request try", async () => {
        const selfUpdate = service(new RefusingDocker(engine.socketPath));
        await expect(selfUpdate.start(actor)).rejects.toThrow("no such device");

        expect(stored()).toMatchObject({
          status: SELF_UPDATE_STATUS.failed,
          message: SELF_UPDATE_TEXT.helperFailed("no such device"),
        });
        expect(stored()!.finishedAt).not.toBeNull();
        expect(engine.containers.has(SELF_UPDATE.helperName)).toBe(false);
        await selfUpdate.view();
        expect(await audit()).toContain(AUDIT_ACTIONS.selfUpdateFinished);

        await service().start(actor);
        expect(engine.containers.get(SELF_UPDATE.helperName)!.State.Running).toBe(true);
      });

      it("goes on when the helper is running after all: only the answer was lost", async () => {
        let removalsBeforeStart = 0;
        const docker = new RefusingDocker(engine.socketPath, () => {
          removalsBeforeStart = helperRemovals().length;
          engine.containers.get(SELF_UPDATE.helperName)!.State = { Status: "running", Running: true };
        });
        const view = await service(docker).start(actor);

        expect(view.last).toMatchObject({ status: SELF_UPDATE_STATUS.updating });
        expect(helperRemovals()).toHaveLength(removalsBeforeStart);
        expect(engine.containers.get(SELF_UPDATE.helperName)!.State.Running).toBe(true);
        expect(await audit()).toContain(AUDIT_ACTIONS.selfUpdateStarted);
      });
    });
  });

  const partway = (original: string) =>
    outcomes.write({
      status: SELF_UPDATE_STATUS.watching,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: REFERENCE,
      startedAt: 1,
      finishedAt: null,
      message: SELF_UPDATE_TEXT.watching,
      recovery: {
        version: SELF_UPDATE.recoveryVersion,
        phase: SELF_UPDATE_PHASE.watching,
        original,
        name: NAME,
        snapshot: { path: "/data/self-update-snapshot.sqlite", schemaVersion: 48 },
      },
    });

  describe("an update that stopped partway", () => {
    it("reads as stopped once no helper runs, and keeps its recovery record out of the view", async () => {
      partway("the-original-container");
      const { last } = await service().view();
      expect(last).toMatchObject({ status: SELF_UPDATE_STATUS.blocked, message: SELF_UPDATE_TEXT.interrupted });
      expect(last).not.toHaveProperty("recovery");

      engine.add(runningContainer(SELF_UPDATE.helperName));
      expect((await service().view()).last).toMatchObject({ status: SELF_UPDATE_STATUS.watching });
    });

    it("takes it up with what was recorded, even with this image already the newest", async () => {
      partway("the-original-container");
      engine.imageIds.set(REFERENCE, OLD_IMAGE);
      engine.imageLabels.set(OLD_IMAGE, {});
      const pullsBefore = engine.pulls.length;
      engine.imageIds.set(NEW_IMAGE, NEW_IMAGE);
      await service().start(actor);

      expect(helperCreations()[0]!.specification).toMatchObject({
        Cmd: ["self-update", "the-original-container", NEW_IMAGE, REFERENCE],
      });
      expect(engine.pulls.length).toBe(pullsBefore);
      expect(stored()).toMatchObject({ status: SELF_UPDATE_STATUS.watching, startedAt: 1 });
    });

    it("records who it is replacing before the helper runs, so even a helper that never ran can be taken up", async () => {
      await service().start(actor);
      expect(stored()!.recovery).toMatchObject({
        phase: SELF_UPDATE_PHASE.preparing,
        original: containerIdOf(NAME),
        name: NAME,
      });
    });
  });

  describe("a record of the last update that cannot be read", () => {
    const WRONG_VERSION = JSON.stringify({
      status: SELF_UPDATE_STATUS.watching,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: REFERENCE,
      startedAt: 1,
      finishedAt: null,
      message: SELF_UPDATE_TEXT.watching,
      recovery: { version: SELF_UPDATE.recoveryVersion + 1, phase: "preparing", original: "c", name: NAME },
    });
    const SECRET = "a-passphrase-nobody-should-see";
    const unreadable = (body: string) => writeFileSync(join(data, SELF_UPDATE.outcomeFile), body);

    it.each([
      ["bytes that are not JSON", `{ ${SECRET}`, SELF_UPDATE_UNREADABLE.notJson],
      ["JSON that is not a record", JSON.stringify({ kept: SECRET }), SELF_UPDATE_UNREADABLE.notTheShape],
      ["a recovery version this one does not read", WRONG_VERSION, SELF_UPDATE_UNREADABLE.notTheShape],
    ])("is told apart from no record at all: %s", (_case, body, reason) => {
      unreadable(body);
      expect(outcomes.read()).toEqual({ state: SELF_UPDATE_RECORD.unreadable, reason });
    });

    it("has no record where there is no file, and reads one that is whole", () => {
      expect(outcomes.read()).toEqual({ state: SELF_UPDATE_RECORD.absent });
      partway("the-original-container");
      expect(outcomes.read()).toMatchObject({
        state: SELF_UPDATE_RECORD.valid,
        outcome: { status: SELF_UPDATE_STATUS.watching },
      });
    });

    it("refuses a new update and makes no helper, leaving the record as it was", async () => {
      unreadable(`{ ${SECRET}`);

      await expect(service().start(actor)).rejects.toMatchObject({
        code: API_ERRORS.selfUpdateRecoveryBlocked,
      });

      expect(helperCreations()).toEqual([]);
      expect(engine.containers.has(SELF_UPDATE.helperName)).toBe(false);
      // The only evidence of an update that may be unfinished is still on disk, byte for byte.
      expect(readFileSync(join(data, SELF_UPDATE.outcomeFile), "utf8")).toBe(`{ ${SECRET}`);
      expect(await audit()).not.toContain(AUDIT_ACTIONS.selfUpdateStarted);
    });

    it("still says how things stand, and says recovery is blocked without repeating the record", async () => {
      unreadable(JSON.stringify({ kept: SECRET }));

      const view = await service().view();

      expect(view).toMatchObject({ unavailable: null, runningImage: OLD_IMAGE, reference: REFERENCE, last: null });
      expect(view.recoveryBlocked).toBe(SELF_UPDATE_TEXT.recoveryBlocked(SELF_UPDATE_UNREADABLE.notTheShape));
      expect(JSON.stringify(view)).not.toContain(SECRET);
    });

    it("lets updates go on again once the record reads, and is no bar to one that is merely unfinished", async () => {
      unreadable(`{ ${SECRET}`);
      await expect(service().start(actor)).rejects.toMatchObject({ code: API_ERRORS.selfUpdateRecoveryBlocked });

      partway("the-original-container");

      expect((await service().view()).recoveryBlocked).toBeNull();
      await service().start(actor);
      expect(helperCreations()).toHaveLength(1);
    });
  });

  it("says since when this container runs its image, and leaves out an update from here that was replaced since", async () => {
    const container = engine.containers.get(NAME)! as { Image?: string; Created?: string };
    container.Created = "2026-11-05T12:00:00Z";
    const went = (to: string) =>
      outcomes.write({
        status: SELF_UPDATE_STATUS.succeeded,
        from: `sha256:${"0".repeat(64)}`,
        to,
        reference: REFERENCE,
        startedAt: 1,
        finishedAt: 2,
        message: SELF_UPDATE_TEXT.succeeded,
      });

    // Updated from here to the image it still runs: that is its last update.
    went(container.Image!);
    expect(await service().view()).toMatchObject({
      runningSince: Date.parse("2026-11-05T12:00:00Z"),
      last: { status: SELF_UPDATE_STATUS.succeeded },
    });

    // Updated from here to an image it no longer runs: someone updated it since, by hand.
    went(NEW_IMAGE);
    expect((await service().view()).last).toBeNull();
  });

  it("puts a finished update in the audit log before the next one writes over it, though nobody read its status", async () => {
    outcomes.write({
      status: SELF_UPDATE_STATUS.rolledBack,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: REFERENCE,
      startedAt: 1,
      finishedAt: 2,
      message: SELF_UPDATE_TEXT.notHealthy,
    });
    const finishedIn = (log: string) => log.split(AUDIT_ACTIONS.selfUpdateFinished).length - 1;

    await service().start(actor);

    const log = await audit();
    expect(finishedIn(log)).toBe(1);
    expect(log).toContain(SELF_UPDATE_STATUS.rolledBack);
    expect(log).toContain(AUDIT_ACTIONS.selfUpdateStarted);
    // The new update's own status reads add nothing for the one before.
    await service().view();
    await service().view();
    expect(finishedIn(await audit())).toBe(1);
  });

  it("puts a finished update in the audit log once, whichever control plane reads it first", async () => {
    outcomes.write({
      status: SELF_UPDATE_STATUS.rolledBack,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: REFERENCE,
      startedAt: 1,
      finishedAt: 2,
      message: SELF_UPDATE_TEXT.notHealthy,
    });
    expect((await service().view()).last).toMatchObject({ status: SELF_UPDATE_STATUS.rolledBack });
    await service().view();
    const finished = (await audit()).split(AUDIT_ACTIONS.selfUpdateFinished).length - 1;
    expect(finished).toBe(1);
  });

  // FIX-207: told once for each update, though the mark that it was told is lost.
  describe("a finished update whose mark in its record cannot be written", () => {
    class LostMark extends SelfUpdateOutcomeFile {
      override write(...given: Parameters<SelfUpdateOutcomeFile["write"]>) {
        if (given[1]?.audited === true) throw new Error("ENOSPC: no space left on device");
        super.write(...given);
      }
    }
    const finished = (attempt: string | null, startedAt = 1) => ({
      status: SELF_UPDATE_STATUS.rolledBack,
      from: OLD_IMAGE,
      to: NEW_IMAGE,
      reference: REFERENCE,
      startedAt,
      finishedAt: startedAt + 1,
      message: SELF_UPDATE_TEXT.notHealthy,
      attempt,
    });
    const told = () =>
      controlPlane.services.databaseHandle.sqlite
        .prepare("SELECT json_extract(details_json, '$.receipt') AS receipt FROM audit_events WHERE action = ?")
        .all(AUDIT_ACTIONS.selfUpdateFinished)
        .map((row) => (row as { receipt: string }).receipt);
    const unmarked = () =>
      new SelfUpdateService({
        docker: new DockerClient(engine.socketPath),
        reference: REFERENCE,
        outcomes: new LostMark(data),
        auditLog: controlPlane.services.auditLog,
        clock: () => controlPlane.clock.now,
        ownContainer: containerIdOf(NAME),
        socketGroup: () => SOCKET_GROUP,
      });
    const ATTEMPT = "88888888-8888-4888-8888-888888888888";

    it("is in the audit log once across reads, a restart and a second start asked for directly", async () => {
      outcomes.write(finished(ATTEMPT));

      await unmarked().view();
      await unmarked().view();
      // A control plane started again reads it as unmarked as ever.
      await unmarked().view();
      await unmarked()
        .start(actor)
        .catch(() => undefined);

      expect(told()).toEqual([ATTEMPT]);
      expect(outcomeIn(outcomes.read())).toMatchObject({ audited: false });
    });

    it("tells two attempts at the same image apart, in the same millisecond or not", async () => {
      outcomes.write(finished(ATTEMPT));
      await unmarked().view();
      outcomes.write(finished("99999999-9999-4999-8999-999999999999"));
      await unmarked().view();
      await unmarked().view();

      expect(told()).toEqual([ATTEMPT, "99999999-9999-4999-8999-999999999999"]);
    });

    it("tells a record from before attempts were kept once, by its target and start", async () => {
      outcomes.write(finished(null, 5));
      await unmarked().view();
      await unmarked().view();
      outcomes.write(finished(null, 6));
      await unmarked().view();

      expect(told()).toEqual([`${NEW_IMAGE}@5`, `${NEW_IMAGE}@6`]);
    });
  });
});
