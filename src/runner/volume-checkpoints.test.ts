import { describe, expect, it } from "vitest";
import type { CheckpointException } from "../shared/protocol.js";
import type { ContainerSummary, DockerVolume } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";
import { CHECKPOINT } from "../shared/constants.js";
import { VolumeCheckpoints, RESTORE_OWNER_LABEL } from "./volume-checkpoints.js";

const TAKEN_AT = Date.UTC(2026, 9, 24, 3, 12);
const LIMIT = 2_000_000_000;
// Autoheal's image as the runner gives it to the helper.
const HELPER_IMAGE = "sha256:runner";
const OLD_ID = "a".repeat(64);

// Vaultwarden as compose runs it: its data volume and a bind mount written, its config read-only, Docker's
// socket, and a tmpfs.
const vaultwarden: ContainerDetails = {
  Id: OLD_ID,
  Name: "/vaultwarden",
  State: { Running: false },
  Config: { Image: "vaultwarden/server:latest" },
  Mounts: [
    {
      Type: "volume",
      Name: "vaultwarden-data",
      Source: "/var/lib/docker/volumes/vaultwarden-data/_data",
      Destination: "/data",
      RW: true,
    },
    { Type: "bind", Source: "/srv/vaultwarden/attachments", Destination: "/attachments", RW: true },
    { Type: "bind", Source: "/srv/vaultwarden/config.json", Destination: "/config.json", RW: false },
    { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true },
    { Type: "tmpfs", Destination: "/tmp", RW: true },
  ],
};

const report = (outcome: string, bytes = 0) =>
  JSON.stringify({ outcome, bytes, availableBytes: 9e10, reason: null, fidelity: CHECKPOINT.fidelity });

function fakeDocker(printed: string, existing: DockerVolume[] = []) {
  const calls: string[] = [];
  const created: Record<string, unknown>[] = [];
  const volumes = new Map(existing.map((volume) => [volume.Name, volume]));
  let output = printed;
  const docker = {
    inspect: async (name: string): Promise<ContainerDetails> =>
      name === "autoheal"
        ? ({
            Name: "/autoheal",
            Image: "sha256:runner",
            State: { Running: true },
            Config: { Image: "autoheal:2" },
          } satisfies ContainerDetails)
        : ({
            Name: `/${name}`,
            State: { Running: false },
            Config: { Image: "sha256:runner" },
          } satisfies ContainerDetails),
    containerSummaries: async (): Promise<ContainerSummary[]> => [],
    removeStopped: async () => {
      calls.push("remove previous helper");
    },
    create: async (name: string, specification: Record<string, unknown>) => {
      calls.push(`create ${name.replace(/[0-9a-f-]{36}$/, "…")}`);
      created.push(specification);
      return name;
    },
    start: async () => void calls.push("start helper"),
    logs: async () => output,
    remove: async () => void calls.push("remove helper"),
    createVolume: async (name: string, labels: Record<string, string>) => {
      calls.push(`create volume ${name}`);
      volumes.set(name, { Name: name, Labels: labels });
    },
    removeVolume: async (name: string) => {
      calls.push(`remove volume ${name}`);
      volumes.delete(name);
    },
    volumes: async (label: string) => {
      const [key, value] = label.split("=");
      return [...volumes.values()].filter((volume) => volume.Labels?.[key!] === value);
    },
  };
  return {
    docker,
    calls,
    created,
    volumes,
    setOutput: (text: string) => {
      output = text;
    },
  };
}

const checkpointsWith = (docker: ReturnType<typeof fakeDocker>["docker"], limitBytes = LIMIT) =>
  new VolumeCheckpoints({
    docker,
    helperImage: async () => HELPER_IMAGE,
    limitBytes,
    now: () => TAKEN_AT,
    sleep: async () => {},
  });

describe("VolumeCheckpoints", () => {
  describe("looking at a running container's data before it is stopped", () => {
    const found = (outcome: string, reason: string | null = null, mount?: number) =>
      JSON.stringify({ outcome, bytes: 0, availableBytes: 0, reason, ...(mount === undefined ? {} : { mount }) });
    const ENTRY_LIMIT = "it holds more than 100,000 files and folders in one mount: the copy's limit on entries";

    it("finds nothing in the way, having mounted each of its writable mounts read-only and nothing to write to", async () => {
      const fake = fakeDocker(found("clear"));
      expect(await checkpointsWith(fake.docker).survey("vaultwarden", vaultwarden)).toBeNull();

      const [helper] = fake.created;
      expect(helper!.Cmd).toEqual(["volume-copy", "survey"]);
      const mounts = (helper!.HostConfig as { Mounts: { Target: string; ReadOnly: boolean; Source: string }[] }).Mounts;
      expect(mounts.map(({ Target, ReadOnly }) => [Target, ReadOnly])).toEqual([
        ["/from/0", true],
        ["/from/1", true],
      ]);
      // It made no volume, no manifest, and removed its helper.
      expect(fake.calls.filter((call) => call.includes("volume"))).toEqual([]);
      expect(fake.calls.at(-1)).toBe("remove helper");
    });

    it("says which mount is in the way by where the container mounts it, and when one of its mounts lies inside another", async () => {
      const fake = fakeDocker(found("blocked", ENTRY_LIMIT, 1));
      expect(await checkpointsWith(fake.docker).survey("vaultwarden", vaultwarden)).toEqual({
        reason: `${ENTRY_LIMIT}, in what it mounts at /attachments`,
        notes: [],
      });

      // A management container that mounts a whole folder of projects, and its own data inside it again.
      const manager: ContainerDetails = {
        ...vaultwarden,
        Mounts: [
          { Type: "bind", Source: "/srv/docker/manager/data", Destination: "/app/data", RW: true },
          { Type: "bind", Source: "/srv/docker", Destination: "/srv/docker", RW: true },
          { Type: "bind", Source: "/srv/docker-other", Destination: "/other", RW: true },
        ],
      };
      expect(
        await checkpointsWith(fakeDocker(found("blocked", ENTRY_LIMIT, 1)).docker).survey("manager", manager),
      ).toEqual({
        reason: `${ENTRY_LIMIT}, in what it mounts at /srv/docker`,
        notes: ["/app/data lies inside what it also mounts at /srv/docker"],
      });
      expect(
        await checkpointsWith(fakeDocker(found("blocked", ENTRY_LIMIT, 0)).docker).survey("manager", manager),
      ).toEqual({
        reason: `${ENTRY_LIMIT}, in what it mounts at /app/data`,
        notes: ["/app/data lies inside what it also mounts at /srv/docker"],
      });
    });

    it("finds what a copy would refuse without a helper: checkpoints off, or a mount with no source", async () => {
      const off = fakeDocker(found("clear"));
      expect(await checkpointsWith(off.docker, 0).survey("vaultwarden", vaultwarden)).toEqual({
        reason: "checkpoints are off on this host",
        notes: [],
      });
      const sourceless = fakeDocker(found("clear"));
      const blocker = await checkpointsWith(sourceless.docker).survey("vaultwarden", {
        ...vaultwarden,
        Mounts: [{ Type: "bind", Destination: "/data", RW: true }],
      });
      expect(blocker?.reason).toBe("a complete, matching data checkpoint is missing or invalid");
      expect([...off.created, ...sourceless.created]).toEqual([]);
    });

    it("says the memory bound for a helper that was killed for its memory and so said nothing", async () => {
      const fake = fakeDocker("");
      const killed = {
        ...fake.docker,
        inspect: async (name: string): Promise<ContainerDetails> =>
          name === "autoheal"
            ? fake.docker.inspect(name)
            : { ...(await fake.docker.inspect(name)), State: { Running: false, OOMKilled: true } },
      };
      const checkpoints = new VolumeCheckpoints({
        docker: killed,
        helperImage: async () => HELPER_IMAGE,
        limitBytes: LIMIT,
        now: () => TAKEN_AT,
        sleep: async () => {},
      });
      expect((await checkpoints.survey("vaultwarden", vaultwarden))?.reason).toBe(
        "the copy ran out of the 128 MiB of memory it is allowed: the copy's limit on memory",
      );
      const taken = await checkpoints.take("vaultwarden", vaultwarden);
      expect(taken.complete).toBe(false);
      expect(taken.outcome).toContain("the copy's limit on memory");
    });

    it("needs no look at a container with nothing writable, and is in the way when the look itself fails", async () => {
      const stateless = fakeDocker(found("clear"));
      expect(await checkpointsWith(stateless.docker).survey("vaultwarden", { ...vaultwarden, Mounts: [] })).toBeNull();
      expect(stateless.created).toEqual([]);

      const garbled = fakeDocker("Segmentation fault");
      expect(await checkpointsWith(garbled.docker).survey("vaultwarden", vaultwarden)).toEqual({
        reason: "the copy said nothing of how it went",
        notes: [],
      });
    });
  });

  // FIX-259: Docker keeps a named volume in a folder of the host; a bind of it, or above it, holds that app's data.
  describe("a bind of the folder Docker keeps another app's named volume in", () => {
    const found = (outcome: string) => JSON.stringify({ outcome, bytes: 0, availableBytes: 0, reason: null });
    const WIKI_VOLUME = "/var/lib/docker/volumes/wiki_data/_data";
    const binding = (folder: string): ContainerDetails => ({
      Id: OLD_ID,
      Name: "/manager",
      State: { Running: true },
      Config: { Image: "manager:1", Labels: { "com.docker.compose.project": "manager" } },
      Mounts: [{ Type: "bind", Source: folder, Destination: "/host", RW: true }],
    });
    const usingVolume = (project: string): ContainerDetails => ({
      Id: "wiki-id",
      Name: "/Wiki",
      State: { Running: true },
      Config: { Image: "wiki:2", Labels: { "com.docker.compose.project": project } },
      Mounts: [{ Type: "volume", Name: "wiki_data", Source: WIKI_VOLUME, Destination: "/data", RW: true }],
    });
    function host(other: ContainerDetails, exceptions: CheckpointException[] = []) {
      const fake = fakeDocker(found("clear"));
      const docker = {
        ...fake.docker,
        containerSummaries: async (): Promise<ContainerSummary[]> => [
          { Id: OLD_ID, Names: ["/manager"], State: "running", Status: "Up" },
          { Id: "wiki-id", Names: ["/Wiki"], State: "running", Status: "Up" },
        ],
        inspect: async (name: string) => (name === "wiki-id" ? other : fake.docker.inspect(name)),
      };
      const checkpoints = new VolumeCheckpoints({
        docker,
        helperImage: async () => HELPER_IMAGE,
        limitBytes: LIMIT,
        now: () => TAKEN_AT,
        sleep: async () => {},
        exceptions: (name) => (name === "manager" ? exceptions : []),
      });
      return { fake, checkpoints };
    }

    it.each([
      ["Docker's volumes folder", "/var/lib/docker/volumes"],
      ["that volume's own folder", WIKI_VOLUME],
      ["the volume's folder above its data", "/var/lib/docker/volumes/wiki_data"],
      ["Docker's root", "/var/lib/docker"],
    ])(
      "waits for a person when it binds %s beside another app's volume, until that mount is reviewed",
      async (_what, folder) => {
        const waits = host(usingVolume("wiki"));
        expect(await waits.checkpoints.survey("manager", binding(folder))).toMatchObject({
          reason: expect.stringContaining("also holds the data of another container (Wiki)"),
        });
        expect(waits.fake.created).toEqual([]);

        const reviewed = host(usingVolume("wiki"), [{ target: "/host", source: folder, kind: "shared_directory" }]);
        expect(await reviewed.checkpoints.survey("manager", binding(folder))).toBeNull();
      },
    );

    it("counts neither its own app's volume, nor a folder that holds no volume, nor a like-named one", async () => {
      expect(
        await host(usingVolume("manager")).checkpoints.survey("manager", binding("/var/lib/docker/volumes")),
      ).toBeNull();
      expect(
        await host(usingVolume("wiki")).checkpoints.survey("manager", binding("/var/lib/docker/image")),
      ).toBeNull();
      expect(
        await host(usingVolume("wiki")).checkpoints.survey("manager", binding("/var/lib/docker/volumes/wiki_dat")),
      ).toBeNull();
    });
  });

  describe("a directory that holds other apps' data", () => {
    const found = (outcome: string) => JSON.stringify({ outcome, bytes: 0, availableBytes: 0, reason: null });
    // A management container: its own data, and the folder of every project mounted whole.
    const manager: ContainerDetails = {
      Id: OLD_ID,
      Name: "/manager",
      State: { Running: true },
      Config: { Image: "manager:1", Labels: { "com.docker.compose.project": "manager" } },
      Mounts: [
        { Type: "bind", Source: "/srv/docker/manager/data", Destination: "/app/data", RW: true },
        { Type: "bind", Source: "/srv/docker", Destination: "/srv/docker", RW: true },
      ],
    };
    const wiki: ContainerDetails = {
      Id: "wiki-id",
      Name: "/Wiki",
      State: { Running: false },
      Config: { Image: "wiki:2", Labels: { "com.docker.compose.project": "wiki" } },
      Mounts: [{ Type: "bind", Source: "/srv/docker/wiki/data", Destination: "/data", RW: true }],
    };
    const REVIEWED = [{ target: "/srv/docker", source: "/srv/docker", kind: "shared_directory" as const }];
    // The host as it is: the manager, and another app whose data lies in the folder the manager mounts.
    function host(printed: string, exceptions: CheckpointException[] = []) {
      const fake = fakeDocker(printed);
      const docker = {
        ...fake.docker,
        containerSummaries: async (): Promise<ContainerSummary[]> => [
          { Id: OLD_ID, Names: ["/manager"], State: "running", Status: "Up" },
          { Id: "wiki-id", Names: ["/Wiki"], State: "exited", Status: "Exited" },
        ],
        inspect: async (name: string) => (name === "wiki-id" ? wiki : fake.docker.inspect(name)),
      };
      const checkpoints = new VolumeCheckpoints({
        docker,
        helperImage: async () => HELPER_IMAGE,
        limitBytes: LIMIT,
        now: () => TAKEN_AT,
        sleep: async () => {},
        exceptions: (name) => (name === "manager" ? exceptions : []),
      });
      return { fake, checkpoints };
    }
    const mountedFrom = (fake: ReturnType<typeof fakeDocker>) =>
      fake.created.flatMap((helper) =>
        (helper.HostConfig as { Mounts: { Source: string; Target: string }[] }).Mounts.filter(({ Target }) =>
          Target.startsWith("/from/"),
        ).map(({ Source }) => Source),
      );

    it("is in the way of a change until a person has reviewed it, with no helper run and the other apps named", async () => {
      const { fake, checkpoints } = host(found("clear"));
      expect(await checkpoints.survey("manager", manager)).toEqual({
        reason:
          "what it mounts at /srv/docker also holds the data of another container (Wiki), which a copy put back would overwrite: review it on this container's Mounts tab",
        notes: [],
      });
      expect(fake.created).toEqual([]);
      expect(await checkpoints.coverage("manager", manager)).toEqual([
        expect.objectContaining({ target: "/app/data", sharedWithCount: 0, leftOut: false }),
        expect.objectContaining({
          target: "/srv/docker",
          sharedWith: ["Wiki"],
          holdsOwn: ["/app/data"],
          leftOut: false,
        }),
      ]);
    });

    it("once reviewed is neither looked at nor copied, while the app's own data inside it still is, and the copy says so", async () => {
      const looked = host(found("clear"), REVIEWED);
      expect(await looked.checkpoints.survey("manager", manager)).toBeNull();
      expect(mountedFrom(looked.fake)).toEqual(["/srv/docker/manager/data"]);

      const copied = host(report("kept", 4_000_000), REVIEWED);
      const taken = await copied.checkpoints.take("manager", { ...manager, State: { Running: false } });
      expect(taken.complete).toBe(true);
      expect(taken.mounts.map(({ target }) => target)).toEqual(["/app/data"]);
      expect(taken.outcome).toContain("Left out of the copy, as reviewed: /srv/docker.");
      expect(mountedFrom(copied.fake)).toEqual(["/srv/docker/manager/data"]);
    });

    it("writes into its copy what the copy does not hold: the directory left out, and each socket or pipe passed over", async () => {
      const SOCKETS = { target: "/app/data", source: "/srv/docker/manager/data", kind: "runtime_objects" as const };
      const kept = JSON.stringify({
        outcome: "kept",
        bytes: 4_000_000,
        availableBytes: 9e10,
        reason: null,
        fidelity: CHECKPOINT.fidelity,
        runtimeObjects: 2,
      });
      const { fake, checkpoints } = host(kept, [...REVIEWED, SOCKETS]);
      const stopped = { ...manager, State: { Running: false } };

      const taken = await checkpoints.take("manager", stopped);

      // The helper is told which mount, by its place among those it copies, and says so in its outcome.
      expect(fake.created.at(-1)!.Cmd).toEqual(["volume-copy", "keep", String(LIMIT), "leave-runtime-objects=0"]);
      expect(taken.complete).toBe(true);
      expect(taken.outcome).toContain("2 sockets and named pipes were left out, as reviewed.");
      expect(taken.outcome).toContain("Left out of the copy, as reviewed: /srv/docker.");
      const manifest = [...fake.volumes.values()].find((volume) => volume.Labels?.[CHECKPOINT.manifestLabel])!;
      expect(JSON.parse(manifest.Labels![CHECKPOINT.manifestLabel]!)).toMatchObject({
        mounts: [{ target: "/app/data", leavesRuntimeObjects: true }],
        leftOut: [{ target: "/srv/docker", source: "/srv/docker" }],
        runtimeObjectsLeftOut: 2,
      });

      // Going back, the same mount passes over what was left out, as the copy was made and not as things are
      // reviewed now.
      fake.setOutput(report("restored"));
      const later = new VolumeCheckpoints({
        docker: {
          ...fake.docker,
          containerSummaries: async (): Promise<ContainerSummary[]> => [
            { Id: "wiki-id", Names: ["/Wiki"], State: "exited", Status: "Exited" },
          ],
          inspect: async (name: string) => (name === "wiki-id" ? wiki : fake.docker.inspect(name)),
        },
        helperImage: async () => HELPER_IMAGE,
        limitBytes: LIMIT,
        now: () => TAKEN_AT,
        sleep: async () => {},
        exceptions: () => REVIEWED,
      });
      expect((await later.restore("manager", stopped)).problem).toBeNull();
      expect(fake.created.at(-1)!.Cmd).toEqual(["volume-copy", "restore", "leave-runtime-objects=0"]);
    });

    it("leaves no socket or pipe out of a mount nobody reviewed, and says where a person may allow it", async () => {
      const blockedBySocket = JSON.stringify({
        outcome: "blocked",
        bytes: 0,
        availableBytes: 0,
        reason: "it holds a socket or a named pipe among its files, which a copy leaves out only once reviewed",
        mount: 0,
      });
      const { fake, checkpoints } = host(blockedBySocket, REVIEWED);
      expect(await checkpoints.survey("manager", manager)).toEqual({
        reason:
          "it holds a socket or a named pipe among its files, which a copy leaves out only once reviewed, in what it mounts at /app/data",
        notes: ["review it on this container's Mounts tab", "/app/data lies inside what it also mounts at /srv/docker"],
      });
      // Nothing was said to the helper about leaving any out.
      expect(fake.created.at(-1)!.Cmd).toEqual(["volume-copy", "survey"]);
    });

    it("is never written by a put-back: only the app's own data goes back, and a copy made before the review is refused", async () => {
      const { fake, checkpoints } = host(report("kept", 4_000_000), REVIEWED);
      const stopped = { ...manager, State: { Running: false } };
      await checkpoints.take("manager", stopped);
      fake.setOutput(report("restored"));
      expect((await checkpoints.restore("manager", stopped)).problem).toBeNull();
      const restore = fake.created.at(-1)!;
      const written = (
        restore.HostConfig as { Mounts: { Source: string; Target: string; ReadOnly: boolean }[] }
      ).Mounts.filter(({ ReadOnly }) => !ReadOnly).map(({ Source }) => Source);
      expect(written).toEqual(["/srv/docker/manager/data"]);

      // A copy that covered the whole directory, from before anyone reviewed it, no longer matches what may go back.
      const before = host(report("kept", 4_000_000));
      await before.checkpoints.take("manager", stopped);
      const after = new VolumeCheckpoints({
        docker: {
          ...before.fake.docker,
          containerSummaries: async (): Promise<ContainerSummary[]> => [
            { Id: "wiki-id", Names: ["/Wiki"], State: "exited", Status: "Exited" },
          ],
          inspect: async (name: string) => (name === "wiki-id" ? wiki : before.fake.docker.inspect(name)),
        },
        helperImage: async () => HELPER_IMAGE,
        limitBytes: LIMIT,
        now: () => TAKEN_AT,
        sleep: async () => {},
        exceptions: () => REVIEWED,
      });
      expect((await after.restore("manager", stopped)).problem).toBe(
        "a complete, matching data checkpoint is missing or invalid",
      );
    });
  });

  it("publishes complete container/mount coverage only after a successful copy", async () => {
    const fake = fakeDocker(report("kept", 38_000_000));
    const taken = await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden);
    expect(taken).toMatchObject({ containerId: OLD_ID, complete: true });
    expect(taken.mounts.map((mount) => mount.target)).toEqual(["/data", "/attachments"]);
    expect(taken.outcome).toContain("(2 mounts, 38 MB)");
    const manifest = [...fake.volumes.values()].find((volume) => volume.Labels?.[CHECKPOINT.manifestLabel]);
    expect(manifest).toBeDefined();
    expect(fake.calls.at(-1)).toBe(`create volume ${manifest!.Name}`);
    expect(fake.calls.indexOf("remove helper")).toBeLessThan(fake.calls.length - 1);
    expect(JSON.parse(manifest!.Labels![CHECKPOINT.manifestLabel]!)).toMatchObject({
      version: 2,
      fidelity: CHECKPOINT.fidelity,
      mounts: [
        { type: "volume", source: "vaultwarden-data", target: "/data" },
        { type: "bind", source: "/srv/vaultwarden/attachments", target: "/attachments" },
      ],
    });
    expect(fake.created[0]).toMatchObject({
      Image: "sha256:runner",
      Cmd: ["volume-copy", "keep", String(LIMIT)],
      User: "0",
      NetworkDisabled: true,
      HostConfig: {
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        CapAdd: ["CHOWN", "DAC_OVERRIDE", "DAC_READ_SEARCH", "FOWNER", "FSETID"],
        NetworkMode: "none",
      },
    });
    const mounts = (fake.created[0]!.HostConfig as { Mounts: { ReadOnly: boolean; Source: string }[] }).Mounts;
    expect(mounts.map((mount) => mount.ReadOnly)).toEqual([true, false, true, false]);
    expect(mounts[0]!.Source).toBe("vaultwarden-data");
  });

  it.each(["too_big", "no_room", "failed", "garbled"])(
    "returns incomplete coverage and cleans up after %s",
    async (outcome) => {
      const fake = fakeDocker(outcome === "garbled" ? "Segmentation fault" : report(outcome, LIMIT + 1));
      const result = await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden);
      expect(result).toMatchObject({ complete: false, containerId: OLD_ID });
      expect(result.mounts).toHaveLength(2);
      expect(result.outcome).toContain("Rolling back is blocked");
      expect(fake.volumes.size).toBe(0);
    },
  );

  it("rejects a successful-looking helper report without the verified fidelity contract", async () => {
    const fake = fakeDocker(JSON.stringify({ outcome: "kept", bytes: 1, availableBytes: 9e10, reason: null }));
    expect((await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden)).complete).toBe(false);
    expect(fake.volumes.size).toBe(0);
  });

  it.each(["legacy-version", "missing-fidelity", "wrong-fidelity"])(
    "retains but refuses %s manifests before mutation",
    async (failure) => {
      const fake = fakeDocker(report("kept"));
      const checkpoints = checkpointsWith(fake.docker);
      await checkpoints.take("vaultwarden", vaultwarden);
      const manifest = [...fake.volumes.values()].find((volume) => volume.Labels?.[CHECKPOINT.manifestLabel])!;
      const value = JSON.parse(manifest.Labels![CHECKPOINT.manifestLabel]!);
      if (failure === "legacy-version") value.version = 1;
      if (failure === "missing-fidelity") delete value.fidelity;
      if (failure === "wrong-fidelity") value.fidelity = "unknown";
      manifest.Labels![CHECKPOINT.manifestLabel] = JSON.stringify(value);
      const before = [...fake.calls];
      expect((await checkpoints.verify("vaultwarden", vaultwarden)).problem).not.toBeNull();
      expect((await checkpoints.restore("vaultwarden", vaultwarden)).problem).not.toBeNull();
      expect(fake.calls).toEqual(before);
      expect(fake.volumes.size).toBe(3);
    },
  );

  it("does not accept a restored report from an older helper without fidelity evidence", async () => {
    const fake = fakeDocker(report("kept"));
    const checkpoints = checkpointsWith(fake.docker);
    await checkpoints.take("vaultwarden", vaultwarden);
    fake.setOutput(JSON.stringify({ outcome: "restored", bytes: 0, availableBytes: 0, reason: null }));
    expect((await checkpoints.restore("vaultwarden", vaultwarden)).problem).not.toBeNull();
  });

  it("handles a thrown copy failure and disabled checkpoints without declaring success", async () => {
    const fake = fakeDocker(report("kept"));
    fake.docker.logs = async () => {
      throw new Error("copy failed");
    };
    expect((await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden)).complete).toBe(false);
    expect(fake.volumes.size).toBe(0);
    expect((await checkpointsWith(fake.docker, 0).take("vaultwarden", vaultwarden)).complete).toBe(false);
    expect((await checkpointsWith(fake.docker, 0).take("whoami", { ...vaultwarden, Mounts: [] })).complete).toBe(true);
  });

  it("does not publish a usable checkpoint when manifest creation fails", async () => {
    const fake = fakeDocker(report("kept"));
    const create = fake.docker.createVolume;
    fake.docker.createVolume = async (name, labels) => {
      if (labels[CHECKPOINT.manifestLabel]) {
        throw new Error("manifest write failed");
      }
      return create(name, labels);
    };
    const result = await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden);
    expect(result.complete).toBe(false);
    expect(fake.volumes.size).toBe(0);
  });

  it("does not mistake a writable mount without a source identity for a stateless container", async () => {
    const fake = fakeDocker(report("kept"));
    const details = { ...vaultwarden, Mounts: [{ Type: "volume", Destination: "/data", RW: true }] };
    expect((await checkpointsWith(fake.docker).take("vaultwarden", details)).complete).toBe(false);
    expect((await checkpointsWith(fake.docker).verify("vaultwarden", details)).problem).not.toBeNull();
    expect(fake.created).toEqual([]);
  });

  it("uses a new generation even when the clock has not advanced", async () => {
    const fake = fakeDocker(report("kept"));
    const checkpoints = checkpointsWith(fake.docker);
    await checkpoints.take("vaultwarden", vaultwarden);
    const first = [...fake.volumes.keys()];
    await checkpoints.take("vaultwarden", vaultwarden);
    expect([...fake.volumes.keys()].every((name) => !first.includes(name))).toBe(true);
    expect(first.every((name) => fake.calls.includes(`remove volume ${name}`))).toBe(true);
  });

  it("preflights without mutation and restores the complete original mount set", async () => {
    const fake = fakeDocker(report("kept", 13));
    const checkpoints = checkpointsWith(fake.docker);
    expect((await checkpoints.take("vaultwarden", vaultwarden)).outcome).toContain("1 kB");
    const before = [...fake.calls];
    expect(await checkpoints.verify("vaultwarden", vaultwarden)).toEqual({ at: TAKEN_AT, problem: null });
    expect(fake.calls).toEqual(before);
    fake.setOutput(report("restored"));
    expect(await checkpoints.restore("vaultwarden", vaultwarden)).toEqual({ at: TAKEN_AT, problem: null });
    expect(fake.created[1]).toMatchObject({ Cmd: ["volume-copy", "restore"] });
    const mounts = (fake.created[1]!.HostConfig as { Mounts: { Source: string }[] }).Mounts;
    expect(mounts[1]!.Source).toBe("vaultwarden-data");
    expect(mounts[3]!.Source).toBe("/srv/vaultwarden/attachments");
  });

  it.each(["missing", "partial", "manifest", "identity", "source", "timestamp", "duplicate", "garbled", "legacy"])(
    "refuses %s checkpoints before any restore helper starts",
    async (failure) => {
      const fake = fakeDocker(report("kept"));
      const checkpoints = checkpointsWith(fake.docker);
      await checkpoints.take("vaultwarden", vaultwarden);
      const manifest = [...fake.volumes.values()].find((volume) => volume.Labels?.[CHECKPOINT.manifestLabel])!;
      const data = [...fake.volumes.values()].find((volume) => volume.Labels?.[CHECKPOINT.targetLabel] === "/data")!;
      let details = structuredClone(vaultwarden);
      if (failure === "missing") {
        fake.volumes.clear();
      }
      if (failure === "partial") {
        fake.volumes.delete(data.Name);
      }
      if (failure === "manifest" || failure === "legacy") {
        fake.volumes.delete(manifest.Name);
      }
      if (failure === "identity") {
        details.Id = "another-container";
      }
      if (failure === "source") {
        details.Mounts![0]!.Name = "another-volume";
      }
      if (failure === "timestamp") {
        data.Labels![CHECKPOINT.takenAtLabel] = "1";
      }
      if (failure === "garbled") {
        manifest.Labels![CHECKPOINT.manifestLabel] = "not json";
      }
      if (failure === "duplicate") {
        const parsed = JSON.parse(manifest.Labels![CHECKPOINT.manifestLabel]!);
        parsed.mounts[1] = parsed.mounts[0];
        manifest.Labels![CHECKPOINT.manifestLabel] = JSON.stringify(parsed);
      }
      const count = fake.created.length;
      expect((await checkpoints.verify("vaultwarden", details)).problem).not.toBeNull();
      expect((await checkpoints.restore("vaultwarden", details)).problem).not.toBeNull();
      expect(fake.created).toHaveLength(count);
    },
  );

  it("refuses a checkpoint deleted after a successful preflight", async () => {
    const fake = fakeDocker(report("kept"));
    const checkpoints = checkpointsWith(fake.docker);
    await checkpoints.take("vaultwarden", vaultwarden);
    expect((await checkpoints.verify("vaultwarden", vaultwarden)).problem).toBeNull();
    fake.volumes.clear();
    expect((await checkpoints.restore("vaultwarden", vaultwarden)).problem).not.toBeNull();
  });

  it("waits for an interrupted restore helper to exit before starting a new copy", async () => {
    const fake = fakeDocker(report("kept"));
    await checkpointsWith(fake.docker).take("vaultwarden", vaultwarden);
    fake.setOutput(report("restored"));
    let oldReads = 0;
    const inspect = fake.docker.inspect;
    fake.docker.inspect = async (name) =>
      name === "previous-helper"
        ? {
            Name: "/previous-helper",
            State: { Running: oldReads++ === 0 },
            Config: { Image: "runner" },
          }
        : inspect(name);
    fake.docker.containerSummaries = async () => [
      {
        Id: "previous-helper",
        Names: ["/previous-helper"],
        State: "running",
        Status: "Up",
        Labels: { [RESTORE_OWNER_LABEL]: OLD_ID },
      },
    ];
    const create = fake.docker.create;
    fake.docker.create = async (name, specification) => {
      expect(oldReads).toBeGreaterThanOrEqual(2);
      return create(name, specification);
    };
    expect((await checkpointsWith(fake.docker).restore("vaultwarden", vaultwarden)).problem).toBeNull();
    expect(fake.created[1]!.Labels).toMatchObject({ [RESTORE_OWNER_LABEL]: OLD_ID });
    expect(fake.calls.indexOf("remove previous helper")).toBeLessThan(fake.calls.lastIndexOf("start helper"));
  });

  it("does not start the restore helper if a source disappears while its mounts are attached", async () => {
    const fake = fakeDocker(report("kept"));
    const checkpoints = checkpointsWith(fake.docker);
    await checkpoints.take("vaultwarden", vaultwarden);
    const create = fake.docker.create;
    fake.docker.create = async (name, specification) => {
      const result = await create(name, specification);
      fake.volumes.clear();
      return result;
    };
    fake.calls.length = 0;
    expect((await checkpoints.restore("vaultwarden", vaultwarden)).problem).not.toBeNull();
    expect(fake.calls).not.toContain("start helper");
    expect(fake.calls.at(-1)).toBe("remove helper");
  });
});
