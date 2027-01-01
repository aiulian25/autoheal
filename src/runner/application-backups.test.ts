import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { APPLICATION_BOOT_DRILL, APPLICATION_BOOT_TEXT } from "../shared/application-backups.js";
import { ApplicationBackups, imageOnHost } from "./application-backups.js";
import { RemedyGuard } from "./remedy-guard.js";
import type { DockerClient } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";
import {
  APPLICATION_HELPER_ERRORS,
  type ApplicationBackupResult,
  type ApplicationBackupTask,
} from "../shared/application-backups.js";
function setup() {
  const containers = new Map<string, ContainerDetails>();
  const volumes = new Map<string, { Name: string; Labels: Record<string, string> }>();
  const calls: string[] = [];
  // The image each helper was created with, the mounts each container was created with, and what each helper was given.
  const helperImages: string[] = [];
  const created = new Map<string, unknown>();
  const inputs: string[] = [];
  const results: ApplicationBackupResult[] = [];
  let now = 1_000_000;
  let reportFails = false,
    stopFails: string | null = null;
  let bootImageGone = false;
  let removeFails = false;
  const member = (name: string, sources: string[], running = true) => {
    const value = {
      Id: `id-${name}`,
      Name: `/${name}`,
      Image: "image",
      Config: { Image: "fixture" },
      HostConfig: {},
      State: { Running: running, ExitCode: 0 },
      Mounts: sources.map((source, i) => ({
        Type: "volume",
        Name: source,
        Source: `/engine/${source}`,
        Destination: `/data/${i}`,
        RW: true,
      })),
    } as ContainerDetails;
    containers.set(value.Id!, value);
    return value;
  };
  member("a", ["one"]);
  member("b", ["one", "two"]);
  member("c", ["two"]);
  member("stopped", ["one"], false);
  member("runner", [], true);
  const docker = {
    setRestartPolicy: async (id: string, policy: { Name: string; MaximumRetryCount: number }) => {
      (await docker.inspect(id))!.HostConfig!.RestartPolicy = policy;
    },
    inspectVolume: async (name: string) => ({ Name: name, Driver: "local", Options: {} }),
    inspect: async (name: string) =>
      containers.get(name) ?? [...containers.values()].find((v) => v.Name === `/${name}`) ?? null,
    containerSummaries: async () =>
      [...containers.values()].map((v) => ({ Id: v.Id, Names: [v.Name], Labels: v.Config.Labels ?? {} })),
    volumes: async (filter: string) => [...volumes.values()].filter((volume) => volume.Labels[filter] !== undefined),
    createVolume: async (name: string, labels: Record<string, string>) => {
      volumes.set(name, { Name: name, Labels: labels });
    },
    removeVolume: async (name: string) => {
      volumes.delete(name);
    },
    stop: async (id: string) => {
      calls.push(`stop:${id}`);
      if (stopFails === id) throw new Error("unavailable");
      (await docker.inspect(id))!.State.Running = false;
    },
    start: async (id: string) => {
      calls.push(`start:${id}`);
      (await docker.inspect(id))!.State.Running = true;
    },
    inspectImage: async (reference: string) => (bootImageGone ? null : { Id: reference }),
    logs: async () => "the database is corrupt",
    remove: async (name: string) => {
      calls.push(`remove:${name}`);
      if (removeFails) return;
      const value = await docker.inspect(name);
      if (value) containers.delete(value.Id!);
    },
    create: async (
      name: string,
      config: { Labels: Record<string, string>; Image: string; HostConfig?: { Mounts?: unknown } },
    ) => {
      helperImages.push(config.Image);
      created.set(name, config.HostConfig?.Mounts);
      const value = member(name, [], false);
      value.Config.Labels = config.Labels;
    },
    removeStopped: async (name: string) => {
      const value = await docker.inspect(name);
      if (value) containers.delete(value.Id!);
    },
    runCommand: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, integrity: "metadata-verified" }),
      stderr: "",
      truncated: false,
    }),
    runInputCommand: async (...[, , input]: unknown[]) => {
      inputs.push(String(input));
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, integrity: "metadata-verified" }),
        stderr: "",
        truncated: false,
      };
    },
    getArchiveStream: async () => Readable.from([Buffer.from("encrypted fixture tar")]),
    putArchiveStream: async (_a: string, _b: string, stream: Readable) => {
      for await (const _chunk of stream) {
        /* drain */
      }
    },
  };
  const guard = new RemedyGuard(new Set());
  const client = {
    authorizeApplicationBackup: async () => true,
    uploadApplicationBackup: async (_task: string, _artifact: string, stream: Readable) => {
      for await (const _chunk of stream) {
        /* drain */
      }
    },
    downloadApplicationBackup: async () => Readable.from([Buffer.from("encrypted fixture tar")]),
    reportApplicationBackup: async (result: ApplicationBackupResult) => {
      if (reportFails) throw new Error("lost response");
      results.push(result);
    },
  };
  const runtime = () =>
    new ApplicationBackups({
      docker: docker as unknown as DockerClient,
      guard,
      selfContainerName: "runner",
      protectedContainers: new Set(),
      dryRun: () => false,
      client,
      wait: async () => undefined,
      clock: () => (now += 3000),
    });
  const task: ApplicationBackupTask = {
    id: randomUUID(),
    planId: randomUUID(),
    hostId: randomUUID(),
    operation: "capture",
    artifactId: randomUUID(),
    recipient: "age1" + "a".repeat(60),
    definition: {
      version: 1,
      name: "fixture",
      containerName: "a",
      consistency: "coordinated-clean-stop",
      exclusiveDockerWriters: true,
      sqlite: null,
      intervalHours: null,
      retain: 3,
    },
    expiresAt: Date.now() + 60000,
  };
  return {
    bootImageIsGone: () => {
      bootImageGone = true;
    },
    removalFails: () => {
      removeFails = true;
    },
    runtime,
    docker,
    task,
    calls,
    helperImages,
    created,
    inputs,
    results,
    containers,
    volumes,
    guard,
    client,
    failStop: (id: string) => {
      stopFails = id;
    },
    failReport: (value: boolean) => {
      reportFails = value;
    },
  };
}
describe("application backups on a host reached over SSH", () => {
  const REFERENCE = "autoheal:dev-latest";
  const onHost = (f: ReturnType<typeof setup>, found: string | null) =>
    new ApplicationBackups({
      docker: f.docker as unknown as DockerClient,
      guard: f.guard,
      selfContainerName: "runner",
      protectedContainers: new Set(),
      dryRun: () => false,
      client: f.client,
      helperImage: imageOnHost(
        {
          inspectImage: async () => (found === null ? null : { Id: found }),
          pull: async () => {
            throw new Error("pull access denied");
          },
        },
        REFERENCE,
      ),
    });

  it("without Autoheal's image there and no way to pull it, refuses before recording or stopping anything, saying why", async () => {
    const f = setup(),
      runtime = onHost(f, null);
    await runtime.initialize();
    const volumes = [...f.volumes.keys()];
    await runtime.run(f.task);
    expect(f.calls).toEqual([]);
    expect([...f.volumes.keys()]).toEqual(volumes);
    expect(f.results[0]).toMatchObject({
      ok: false,
      message: APPLICATION_HELPER_ERRORS.imageMissing(REFERENCE, "pull access denied"),
      stopped: [],
    });
    expect(runtime.isBlocked("a")).toBe(false);
  });

  it("with it there, copies in it, as a runner copies in its own image", async () => {
    const f = setup(),
      runtime = onHost(f, "sha256:loaded");
    await runtime.initialize();
    await runtime.run(f.task);
    expect(f.results.at(-1)).toMatchObject({ ok: true });
    expect(f.helperImages).toEqual(["sha256:loaded"]);
    expect(f.calls).toContain("stop:id-a");
  });
});

describe("application writer orchestration", () => {
  it("discovers transitive shared writers and compensates a partial stop without starting originally stopped members", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    expect((await runtime.discover("a")).members.map((m) => m.name)).toEqual(["a", "b", "c", "stopped"]);
    f.failStop("id-b");
    await runtime.run(f.task);
    expect(f.calls).toContain("start:id-a");
    expect(f.calls).not.toContain("start:id-stopped");
    expect(f.results.at(-1)).toMatchObject({ ok: false, stopped: ["b"] });
    expect(runtime.isBlocked("a")).toBe(true);
  });
  it("retries only a durable outcome after reconstruction, without executing capture again", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    f.failReport(true);
    await runtime.run(f.task);
    const stops = f.calls.filter((c) => c.startsWith("stop:")).length;
    expect(f.volumes.size).toBeGreaterThan(0);
    const restarted = f.runtime();
    await restarted.initialize();
    f.failReport(false);
    await restarted.run(f.task);
    expect(f.calls.filter((c) => c.startsWith("stop:")).length).toBe(stops);
    expect(f.results).toHaveLength(1);
    expect(f.results[0]).toMatchObject({ ok: true });
  });
  it("refuses changed reviewed resources before stopping any writer", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    await runtime.run({ ...f.task, operation: "restore", expectedFingerprint: "0".repeat(64) });
    expect(f.calls).toEqual([]);
    expect(f.results[0]).toMatchObject({ ok: false, stopped: [] });
  });
  it("keeps an interrupted restore block across reconstruction and blocks normal healing", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    await runtime.journal.save({
      version: 1,
      id: f.task.id,
      revision: 0,
      operation: "restore",
      artifactId: f.task.artifactId,
      phase: "restoring",
      members: [{ name: "a", id: "id-a", running: true }],
      blocked: true,
      result: null,
    });
    const restarted = f.runtime();
    await restarted.initialize();
    f.guard.externalRecoveryBlocked = (name, id) => restarted.isBlocked(name, id);
    expect(restarted.isBlocked("alias", "id-a")).toBe(true);
    expect(f.guard.claim("a")).toBe(false);
    await restarted.flush();
    expect(f.results[0]).toMatchObject({ ok: false, stopped: ["a"] });
    expect(restarted.isBlocked("a")).toBe(true);
  });
  describe("the safety copy a restore takes first", () => {
    const SAFETY_ARTIFACT = "22222222-2222-4222-8222-222222222222";
    const restoring = async (
      f: ReturnType<typeof setup>,
      runtime: ReturnType<ReturnType<typeof setup>["runtime"]>,
    ) => ({
      ...f.task,
      operation: "restore" as const,
      expectedFingerprint: (await runtime.discover("a")).fingerprint,
      identity: "AGE-SECRET-KEY-" + "A".repeat(50),
      safetyArtifactId: SAFETY_ARTIFACT,
      safetyRecipient: f.task.recipient,
    });
    // What the dashboard received for the safety copy, to hold the runner's word against.
    const receiving = (f: ReturnType<typeof setup>) => {
      const received = { bytes: 0, hash: createHash("sha256"), artifact: "" };
      f.client.uploadApplicationBackup = async (_task: string, artifact: string, stream: Readable) => {
        received.artifact = artifact;
        for await (const chunk of stream) {
          received.bytes += (chunk as Buffer).length;
          received.hash.update(chunk as Buffer);
        }
      };
      return received;
    };

    it("is named in the restore's result with what it was copied from, as a capture is", async () => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      const received = receiving(f);
      const task = await restoring(f, runtime);

      await runtime.run(task);

      const result = f.results.at(-1)!;
      expect(result.ok).toBe(true);
      expect(received.artifact).toBe(SAFETY_ARTIFACT);
      expect(result.safety).toMatchObject({
        fingerprint: task.expectedFingerprint,
        payloadBytes: received.bytes,
        payloadSha256: received.hash.digest("hex"),
      });
    });

    it("is still named when the restore fails after it was taken", async () => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      const received = receiving(f);
      const task = await restoring(f, runtime);
      const { authorizeApplicationBackup } = f.client;
      // The data cannot be put in once the writers are stopped and the safety copy is taken.
      f.client.authorizeApplicationBackup = async () => {
        f.docker.putArchiveStream = async () => {
          throw new Error("no space left");
        };
        return authorizeApplicationBackup();
      };

      await runtime.run(task);

      const result = f.results.at(-1)!;
      expect(result.ok).toBe(false);
      expect(result.recoveryRequired).toBe(true);
      expect(result.safety).toMatchObject({ fingerprint: task.expectedFingerprint, payloadBytes: received.bytes });
    });
  });
  // FIX-077: the runner that comes back after dying mid-restore still says what its safety copy held.
  describe("a restore interrupted after its safety copy was taken", () => {
    const RECEIPT = { fingerprint: "f".repeat(64), payloadBytes: 2048, payloadSha256: "e".repeat(64) };
    const interrupted = async (f: ReturnType<typeof setup>, safety?: typeof RECEIPT) => {
      const before = f.runtime();
      await before.initialize();
      await before.journal.save({
        version: 1,
        id: f.task.id,
        revision: 0,
        operation: "restore",
        artifactId: f.task.artifactId,
        phase: "restoring",
        members: [{ name: "a", id: "id-a", running: true }],
        blocked: true,
        result: null,
        ...(safety ? { safety } : {}),
      });
      const restarted = f.runtime();
      await restarted.initialize();
      return restarted;
    };

    it("names the copy in the report it makes at its start, and again when asked again", async () => {
      const f = setup();
      const restarted = await interrupted(f, RECEIPT);

      await restarted.flush();
      expect(f.results[0]).toMatchObject({ ok: false, recoveryRequired: true, stopped: ["a"], safety: RECEIPT });

      // Reported twice, as after a lost answer: the same word both times.
      const again = f.runtime();
      await again.initialize();
      await again.flush();
      expect(
        f.results.every((result) => result.safety === undefined || result.safety.payloadSha256 === "e".repeat(64)),
      ).toBe(true);
      expect(restarted.isBlocked("a")).toBe(true);
    });

    it("names no copy where none was on record", async () => {
      const f = setup();
      const restarted = await interrupted(f);

      await restarted.flush();

      expect(f.results[0]).toMatchObject({ ok: false, recoveryRequired: true });
      expect(f.results[0]!.safety).toBeUndefined();
    });

    it("names it too when a recovery asked for again cannot settle what the last one left", async () => {
      const f = setup();
      const restarted = await interrupted(f, RECEIPT);
      await restarted.flush();
      f.docker.inspect = async () => {
        throw new Error("Docker is not answering");
      };

      await restarted.run({ ...f.task, operation: "restore", resume: true, attempt: 1 });

      const last = f.results.at(-1)!;
      expect(last).toMatchObject({ attempt: 1, ok: false, recoveryRequired: true, safety: RECEIPT });
    });
  });
  it("refuses unlimited shutdown grace before stopping writers", async () => {
    const f = setup(),
      runtime = f.runtime();
    f.containers.get("id-a")!.Config.StopTimeout = -1;
    await runtime.initialize();
    await runtime.run(f.task);
    expect(f.calls).toEqual([]);
    expect(f.results[0]?.ok).toBe(false);
  });
  it("includes mount targets in the immutable coverage fingerprint", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    const before = (await runtime.discover("a")).fingerprint;
    f.containers.get("id-a")!.Mounts![0]!.Destination = "/different";
    expect((await runtime.discover("a")).fingerprint).not.toBe(before);
  });
  it("restores original Docker restart policies after successful capture", async () => {
    const f = setup(),
      runtime = f.runtime();
    f.containers.get("id-a")!.HostConfig!.RestartPolicy = { Name: "always", MaximumRetryCount: 0 };
    await runtime.initialize();
    await runtime.run(f.task);
    expect(f.results[0]).toMatchObject({ ok: true });
    expect(f.containers.get("id-a")!.HostConfig!.RestartPolicy?.Name).toBe("always");
  });
  it("settles a surviving task helper before restarting an original writer on resume", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    f.containers.get("id-a")!.State.Running = false;
    const helper = {
      Id: "surviving-helper",
      Name: "/surviving-helper",
      Image: "fixture",
      Config: { Image: "fixture", Labels: { "autoheal.application-backup.task": f.task.id } },
      HostConfig: {},
      State: { Running: true, ExitCode: 0 },
      Mounts: [],
    } as ContainerDetails;
    f.containers.set(helper.Id!, helper);
    await runtime.journal.save({
      version: 1,
      id: f.task.id,
      revision: 0,
      operation: "capture",
      artifactId: f.task.artifactId,
      phase: "stopping",
      members: [{ name: "a", id: "id-a", running: true }],
      blocked: true,
      result: null,
    });
    await runtime.run({ ...f.task, resume: true, attempt: 1 });
    expect(f.calls.indexOf("stop:surviving-helper")).toBeLessThan(f.calls.indexOf("start:id-a"));
    expect(f.containers.has("surviving-helper")).toBe(false);
  });
  it("keeps recovery blocked if the surviving helper cannot stop", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    f.containers.get("id-a")!.State.Running = false;
    const helper = {
      Id: "surviving-helper",
      Name: "/surviving-helper",
      Image: "fixture",
      Config: { Image: "fixture", Labels: { "autoheal.application-backup.task": f.task.id } },
      HostConfig: {},
      State: { Running: true, ExitCode: 0 },
      Mounts: [],
    } as ContainerDetails;
    f.containers.set(helper.Id!, helper);
    f.failStop("surviving-helper");
    await runtime.journal.save({
      version: 1,
      id: f.task.id,
      revision: 0,
      operation: "capture",
      artifactId: f.task.artifactId,
      phase: "stopping",
      members: [{ name: "a", id: "id-a", running: true }],
      blocked: true,
      result: null,
    });
    await runtime.run({ ...f.task, resume: true, attempt: 1 });
    expect(f.calls).not.toContain("start:id-a");
    expect(runtime.isBlocked("a")).toBe(true);
    expect(f.results.at(-1)).toMatchObject({ attempt: 1, recoveryRequired: true });
  });
  describe("the volumes a copy passes through", () => {
    const passing = (f: ReturnType<typeof setup>) =>
      [...f.volumes.keys()].filter((name) => /^autoheal-application-(artifact|download)-/.test(name));
    const failedVerification = async () => ({
      exitCode: 1,
      stdout: JSON.stringify({ ok: false }),
      stderr: "",
      truncated: false,
    });

    it("are not left when a capture's helper cannot be made ready", async () => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      f.docker.runCommand = failedVerification;
      await runtime.run(f.task);
      expect(f.results.at(-1)?.ok).toBe(false);
      expect(passing(f)).toEqual([]);
    });

    it("are not left by a capture whose helper will not stop, which still fails saying so", async () => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      const stop = f.docker.stop;
      f.docker.stop = async (id: string) => {
        if (id.startsWith("autoheal-application-helper-")) throw new Error("the helper would not stop");
        await stop(id);
      };
      await runtime.run(f.task);
      expect(f.results.at(-1)).toMatchObject({ ok: false });
      expect(passing(f)).toEqual([]);
    });

    it.each([
      [
        "the backup does not arrive",
        (f: ReturnType<typeof setup>) => {
          f.client.downloadApplicationBackup = async () => {
            throw new Error("the control plane went away");
          };
        },
      ],
      [
        "it cannot be put in",
        (f: ReturnType<typeof setup>) => {
          f.docker.putArchiveStream = async () => {
            throw new Error("no space left");
          };
        },
      ],
      [
        "its helper cannot be made",
        (f: ReturnType<typeof setup>) => {
          f.docker.create = async () => {
            throw new Error("no such image");
          };
        },
      ],
    ])("are not left by a restore when %s", async (_what, breakIt) => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      const expectedFingerprint = (await runtime.discover("a")).fingerprint;
      breakIt(f);
      await runtime.run({
        ...f.task,
        operation: "restore",
        expectedFingerprint,
        identity: "AGE-SECRET-KEY-" + "A".repeat(50),
      });
      expect(f.results.at(-1)?.ok).toBe(false);
      expect(passing(f)).toEqual([]);
    });

    it("left by a removal that failed, are swept as the runner starts, but for work the journal holds", async () => {
      const f = setup(),
        runtime = f.runtime();
      await runtime.initialize();
      await runtime.journal.save({
        version: 1,
        id: f.task.id,
        revision: 0,
        operation: "restore",
        artifactId: f.task.artifactId,
        phase: "restoring",
        members: [{ name: "a", id: "id-a", running: true }],
        blocked: true,
        result: null,
      });
      const left = (name: string, label: string, value: string) =>
        f.volumes.set(name, { Name: name, Labels: { [label]: value } });
      left("autoheal-application-artifact-old", "autoheal.application-backup.artifact", "old");
      left("autoheal-application-download-old", "autoheal.application-backup.download", "old");
      left(`autoheal-application-download-${f.task.id}`, "autoheal.application-backup.download", f.task.id);
      await f.runtime().initialize();
      expect(passing(f)).toEqual([`autoheal-application-download-${f.task.id}`]);
    });
  });

  it("settles a source stream error without hanging or starting a second copy", async () => {
    const f = setup(),
      runtime = f.runtime();
    await runtime.initialize();
    f.docker.getArchiveStream = async () =>
      Readable.from(
        (async function* () {
          yield Buffer.from("partial");
          throw new Error("archive source failed");
        })(),
      );
    await runtime.run(f.task);
    expect(f.results.at(-1)).toMatchObject({ ok: false, stopped: [] });
    expect(f.containers.get("id-a")!.State.Running).toBe(true);
  });

  describe("a boot drill", () => {
    const IMAGE = "sha256:backed-up";
    const recipe = { readySeconds: 5, environment: [{ name: "APP_MODE", value: "test" }] };
    const bootTask = (fixture: ReturnType<typeof setup>): ApplicationBackupTask => ({
      ...fixture.task,
      operation: "boot-drill",
      identity: "AGE-SECRET-KEY-" + "A".repeat(50),
      imageId: IMAGE,
      definition: { ...fixture.task.definition, bootDrill: recipe },
    });
    const booted = async (fixture: ReturnType<typeof setup>) => {
      const app = fixture.runtime();
      await app.initialize();
      await app.run(bootTask(fixture));
      return fixture.results.at(-1)!;
    };

    // The mounts its boot was made with: the copies are in source order, one (index 0) and two (index 1).
    const bootMounts = (fixture: ReturnType<typeof setup>) =>
      [...fixture.created].find(([name]) => name.startsWith(APPLICATION_BOOT_DRILL.containerPrefix))?.[1];
    const clone = (fixture: ReturnType<typeof setup>, index: number) =>
      `autoheal-application-drill-${fixture.task.id}-${index}`;

    it("mounts only the application's own data, at its own paths, never a copy only another service uses", async () => {
      const fixture = setup();
      await booted(fixture);
      // a mounts one at /data/0; c mounts two at /data/0 too, which a's boot must not get.
      expect(bootMounts(fixture)).toEqual([{ Type: "volume", Source: clone(fixture, 0), Target: "/data/0" }]);
    });

    it("mounts one copy at each path the application has it, and the other service's data at its own path", async () => {
      const aliased = setup();
      const a = aliased.containers.get("id-a")!;
      a.Mounts = [...a.Mounts!, { ...a.Mounts![0]!, Destination: "/data/1" }];
      await booted(aliased);
      expect(bootMounts(aliased)).toEqual([
        { Type: "volume", Source: clone(aliased, 0), Target: "/data/0" },
        { Type: "volume", Source: clone(aliased, 0), Target: "/data/1" },
      ]);

      const other = setup();
      other.task.definition = { ...other.task.definition, containerName: "c" };
      await booted(other);
      expect(bootMounts(other)).toEqual([{ Type: "volume", Source: clone(other, 1), Target: "/data/0" }]);
    });

    it("finds the SQLite file in the application's own copy, where another service has other data at that path", async () => {
      const fixture = setup();
      fixture.task.definition = {
        ...fixture.task.definition,
        containerName: "c",
        sqlite: { mountTarget: "/data/0", path: "app.db" },
      };
      await booted(fixture);
      expect(JSON.parse(fixture.inputs.at(-1)!)).toMatchObject({ index: 1 });

      const nowhere = setup();
      nowhere.task.definition = { ...nowhere.task.definition, sqlite: { mountTarget: "/nowhere", path: "app.db" } };
      const result = await booted(nowhere);
      expect(result.ok).toBe(false);
      expect(result.boot?.problem).toContain(APPLICATION_BOOT_TEXT.sqliteUnmapped("/nowhere"));
    });

    // FIX-242: the helper's request as a saved plan makes it, multibyte paths and all, and never one it would refuse.
    it("hands the helper a plan's request whole, its paths in letters of more than one byte at their longest", async () => {
      const fixture = setup();
      const path = "é".repeat(512);
      fixture.task.definition = {
        ...fixture.task.definition,
        containerName: "c",
        sqlite: { mountTarget: "/data/0", path },
      };
      expect((await booted(fixture)).ok).toBe(true);
      const sent = fixture.inputs.at(-1)!;
      expect(Buffer.byteLength(sent)).toBeGreaterThan(1025);
      expect(JSON.parse(sent)).toMatchObject({ sqlite: { mountTarget: "/data/0", path }, index: 1 });
    });

    it("starts the application on clones, says it did, leaves nothing, and touches nothing live", async () => {
      const fixture = setup();
      const liveBefore = [...fixture.volumes.keys()];
      const result = await booted(fixture);
      expect(result).toMatchObject({
        ok: true,
        message: APPLICATION_BOOT_TEXT.notProven,
        boot: { imageId: IMAGE, readiness: "stayed-running", problem: null, left: [] },
      });
      // A helper of its own is stopped; never one of the application's.
      expect(fixture.calls.filter((call) => /^stop:id-(a|b|c|stopped)$/.test(call))).toEqual([]);
      expect([...fixture.volumes.keys()]).toEqual(liveBefore);
      expect([...fixture.containers.keys()].some((name) => name.includes("boot-drill"))).toBe(false);
      for (const name of ["a", "b", "c", "runner"]) {
        expect((await fixture.docker.inspect(name))?.State.Running).toBe(true);
      }
    });

    it("fails clearly for an image no longer there, with the backup's data still restored and removed", async () => {
      const fixture = setup();
      fixture.bootImageIsGone();
      const result = await booted(fixture);
      expect(result.ok).toBe(false);
      expect(result.recoveryRequired).toBeUndefined();
      expect(result.message).toContain(APPLICATION_BOOT_TEXT.imageGone);
      expect(result.boot).toMatchObject({ readiness: null, left: [] });
    });

    it("fails clearly for a backup that will not restore, starting nothing", async () => {
      const fixture = setup();
      fixture.docker.runInputCommand = async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ ok: false }),
        stderr: "not a valid backup",
        truncated: false,
      });
      fixture.docker.runCommand = fixture.docker.runInputCommand;
      const result = await booted(fixture);
      expect(result.ok).toBe(false);
      expect(result.integrity).toBeUndefined();
      expect(result.boot?.readiness).toBeNull();
    });

    it("names what it could not remove", async () => {
      const fixture = setup();
      fixture.removalFails();
      const result = await booted(fixture);
      expect(result.boot?.left.join()).toContain("boot-drill");
    });

    it("names and later sweeps its copy of the backup, as it does its clones", async () => {
      const fixture = setup();
      const removeVolume = fixture.docker.removeVolume;
      fixture.docker.removeVolume = async () => {
        throw new Error("in use");
      };
      const result = await booted(fixture);
      expect(result.boot?.left.join()).toContain("autoheal-application-download-");
      expect(result.boot?.left.join()).toContain("autoheal-application-drill-");
      fixture.docker.removeVolume = removeVolume;
      await fixture.runtime().initialize();
      const remaining = [...fixture.volumes.keys()].join();
      expect(remaining).not.toContain("autoheal-application-download-");
      expect(remaining).not.toContain("autoheal-application-drill-");
    });

    it("says it passed only on a health check", async () => {
      const fixture = setup();
      fixture.docker.create = (async (name: string, config: { Labels: Record<string, string> }) => {
        const value = {
          Id: `id-${name}`,
          Name: `/${name}`,
          Image: "image",
          Config: { Image: "fixture", Labels: config.Labels },
          HostConfig: {},
          Mounts: [],
          State: { Running: false, ExitCode: 0, Health: { Status: "healthy" } },
        } as unknown as ContainerDetails;
        fixture.containers.set(value.Id!, value);
      }) as never;
      const result = await booted(fixture);
      expect(result).toMatchObject({ ok: true, message: APPLICATION_BOOT_TEXT.passed, boot: { readiness: "healthy" } });
    });

    it("removes what a crash left of one when the runner starts", async () => {
      const fixture = setup();
      const leftover = await fixture.docker.create("autoheal-helper-boot-drill-old", {
        Labels: { [APPLICATION_BOOT_DRILL.label]: "old" },
        Image: IMAGE,
      });
      void leftover;
      fixture.volumes.set("autoheal-application-drill-old-0", {
        Name: "autoheal-application-drill-old-0",
        Labels: { [APPLICATION_BOOT_DRILL.volumeLabel]: "old" },
      });
      await fixture.runtime().initialize();
      expect(await fixture.docker.inspect("autoheal-helper-boot-drill-old")).toBeNull();
      expect(fixture.volumes.has("autoheal-application-drill-old-0")).toBe(false);
    });

    it("records the image a capture was made with", async () => {
      const fixture = setup();
      (await fixture.docker.inspect("a"))!.Image = IMAGE;
      const app = fixture.runtime();
      await app.initialize();
      await app.run(fixture.task);
      expect(fixture.results.at(-1)).toMatchObject({ ok: true, imageId: IMAGE });
    });
  });
});

describe("Autoheal's image on a host reached over SSH", () => {
  const REFERENCE = "ghcr.io/example/autoheal:1";
  it("is pulled the first time a helper needs it, once for helpers asking together", async () => {
    let present: string | null = null;
    const pulls: string[] = [];
    const image = imageOnHost(
      {
        inspectImage: async () => (present === null ? null : { Id: present }),
        pull: async (reference: string) => {
          pulls.push(reference);
          await Promise.resolve();
          present = "sha256:pulled";
        },
      },
      REFERENCE,
    );
    expect(await Promise.all([image(), image()])).toEqual(["sha256:pulled", "sha256:pulled"]);
    expect(await image()).toBe("sha256:pulled");
    expect(pulls).toEqual([REFERENCE]);
  });
});
