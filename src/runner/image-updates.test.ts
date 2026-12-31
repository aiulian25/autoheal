import { describe, expect, it } from "vitest";
import { REGISTRY } from "../shared/constants.js";
import type { ContainerSummary, ImageDetails } from "./docker-client.js";
import { ImageUpdateChecker } from "./image-updates.js";
import type { ContainerDetails } from "./incident-report.js";
import type { ImageReference } from "./registry-client.js";

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const imageId = (character: string) => `sha256:${character.repeat(63)}0`;

const labelled = (version: string) => ({
  version,
  revision: null,
  source: "https://github.com/example/app",
  createdAt: Date.UTC(2026, 9, 24),
});

const summary = (name: string, image: string, id: string): ContainerSummary => ({
  Id: name,
  Names: [`/${name}`],
  Image: image,
  ImageID: id,
  State: "running",
  Status: "Up",
});

describe("ImageUpdateChecker", () => {
  const images = new Map<string, ImageDetails>([
    [imageId("a"), { Id: imageId("a"), RepoDigests: [`nginx@${digest("1")}`] }],
    [imageId("b"), { Id: imageId("b"), RepoDigests: [`ghcr.io/example/app@${digest("2")}`] }],
    // Built on the host: no registry knows it.
    [imageId("c"), { Id: imageId("c"), RepoTags: ["my-build:dev"], RepoDigests: [] }],
    // Pulled, then its tag moved on to a newer image (docker compose pull without up): no names left.
    [imageId("g"), { Id: imageId("g"), RepoTags: [], RepoDigests: [] }],
    [imageId("d"), { Id: imageId("d"), RepoDigests: [`registry.lan/private@${digest("4")}`] }],
    // The containerd image store gives an image built here a digest too, under its own name.
    [imageId("f"), { Id: imageId("f"), RepoDigests: [`redis@${imageId("f")}`] }],
  ]);
  // The containerd image store forgets an image once its tag moves on: "moved" runs one of those.
  const created: Record<string, string> = { moved: "ghcr.io/example/moved:1", pulled: "ghcr.io/example/pulled:1" };
  let summaries: ContainerSummary[] = [];
  let registryDown = false;
  const asked: string[] = [];
  const labelsRead: string[] = [];
  // What each tag points to now, and every image each repository ever published.
  const tags: Record<string, string> = {
    "library/nginx": digest("1"),
    "example/app": digest("9"),
    "library/redis": digest("7"),
    "example/moved": digest("8"),
    "example/pulled": digest("6"),
    private: digest("4"),
  };
  const published: Record<string, string[]> = {
    "example/app": [digest("2"), digest("9")],
    "example/moved": [imageId("e"), digest("8")],
    "example/pulled": [imageId("g"), digest("6")],
  };
  const checker = new ImageUpdateChecker(
    {
      containerSummaries: async () => summaries,
      inspect: async (name) =>
        created[name] === undefined
          ? null
          : ({ Name: `/${name}`, State: {}, Config: { Image: created[name]! } } satisfies ContainerDetails),
      inspectImage: async (reference) => images.get(reference) ?? null,
    },
    {
      tags: async () => [],
      digest: async (reference: ImageReference) => {
        asked.push(`${reference.registry}/${reference.repository}:${reference.tag}`);
        if (registryDown || reference.repository === "private") {
          throw new Error("unauthorized");
        }
        if (!reference.tag.startsWith("sha256:")) {
          return tags[reference.repository]!;
        }
        if (!(published[reference.repository] ?? []).includes(reference.tag)) {
          throw new Error("the registry answered HTTP 404");
        }
        return reference.tag;
      },
      labels: async (reference: ImageReference, remoteDigest: string) => {
        labelsRead.push(`${reference.repository}@${remoteDigest}`);
        return labelled("2.1.0");
      },
    },
    () => 1_000,
  );

  it("compares each image's recorded digests with what its tag points to now, once per image", async () => {
    summaries = [
      summary("web", "nginx", imageId("a")),
      summary("web-2", "nginx", imageId("a")),
      summary("app", "ghcr.io/example/app:2", imageId("b")),
      summary("local", "my-build:dev", imageId("c")),
      summary("pinned", `nginx@${digest("1")}`, imageId("a")),
      summary("private", "registry.lan/private:1", imageId("d")),
    ];
    expect(await checker.checkAll()).toEqual({ images: 3, available: 1, unknown: 1 });
    expect(asked).toEqual([
      "registry-1.docker.io/library/nginx:latest",
      "ghcr.io/example/app:2",
      "registry.lan/private:1",
      // A newer digest behind the tag, and the registry knows the one running: an update.
      `ghcr.io/example/app:${digest("2")}`,
    ]);
    expect(checker.resultFor(imageId("a"), "nginx")).toEqual({
      status: "current",
      checkedAt: 1_000,
      remoteDigest: digest("1"),
      remote: null,
      reason: null,
    });
    // Only the newer image's labels are read.
    expect(checker.resultFor(imageId("b"), "ghcr.io/example/app:2")).toEqual({
      status: "available",
      checkedAt: 1_000,
      remoteDigest: digest("9"),
      remote: labelled("2.1.0"),
      reason: null,
    });
    expect(labelsRead).toEqual([`example/app@${digest("9")}`]);
    expect(checker.resultFor(imageId("c"), "my-build:dev")).toBeNull();
    expect(checker.resultFor(imageId("d"), "registry.lan/private:1")).toMatchObject({
      status: "unknown",
      reason: "unauthorized",
    });
  });

  it("reads a newer image's labels once, and keeps the last answer and why while a registry is down", async () => {
    summaries = [summary("app", "ghcr.io/example/app:2", imageId("b"))];
    await checker.checkAll();
    expect(labelsRead).toHaveLength(1);
    registryDown = true;
    await checker.checkAll();
    expect(checker.resultFor(imageId("b"), "ghcr.io/example/app:2")).toMatchObject({
      status: "available",
      remote: labelled("2.1.0"),
      reason: "unauthorized",
    });
    expect(checker.resultFor(imageId("a"), "nginx")).toBeNull();
  });

  it("never offers a public image in place of one built here under the same name, and says why", async () => {
    registryDown = false;
    summaries = [summary("cache", "redis", imageId("f"))];
    await checker.checkAll();
    expect(checker.resultFor(imageId("f"), "redis")).toMatchObject({
      status: "unknown",
      reason: "the registry does not know the image it runs: built here, or pulled from elsewhere",
    });
  });

  it("follows a container whose tag moved on to a newer image, by the name it was created with", async () => {
    summaries = [summary("moved", imageId("e"), imageId("e"))];
    await checker.checkAll();
    expect(checker.resultFor(imageId("e"), "ghcr.io/example/moved:1")).toEqual({
      status: "available",
      checkedAt: 1_000,
      remoteDigest: digest("8"),
      remote: labelled("2.1.0"),
      reason: null,
    });
  });

  it("follows a container whose image was pulled again under its tag, and skips one labelled off", async () => {
    summaries = [
      summary("pulled", imageId("g"), imageId("g")),
      { ...summary("pinned-on-purpose", "nginx", imageId("a")), Labels: { "autoheal.update": "off" } },
    ];
    asked.length = 0;
    await checker.checkAll();
    expect(checker.resultFor(imageId("g"), "ghcr.io/example/pulled:1")?.status).toBe("available");
    expect(asked.some((reference) => reference.includes("nginx"))).toBe(false);
  });

  it("runs one check at a time: a second request while one runs shares it", async () => {
    registryDown = false;
    summaries = [summary("app", "ghcr.io/example/app:2", imageId("b"))];
    asked.length = 0;
    const [first, second] = await Promise.all([checker.checkAll(), checker.checkAll()]);
    expect(second).toEqual(first);
    expect(asked.filter((reference) => reference === "ghcr.io/example/app:2")).toHaveLength(1);
  });

  it("reads at most three new images' labels from Docker Hub in one check, and the rest at the next", async () => {
    const names = ["one", "two", "three", "four"];
    const newDigests: Record<string, string> = {
      one: digest("5"),
      two: digest("6"),
      three: digest("7"),
      four: digest("8"),
    };
    const read: string[] = [];
    const hub = new ImageUpdateChecker(
      {
        containerSummaries: async () =>
          names.map((name, index) => summary(name, `example/${name}`, imageId(`${index}`))),
        inspect: async () => null,
        inspectImage: async (reference) => ({ Id: reference, RepoDigests: [`example/any@${digest("1")}`] }),
      },
      {
        tags: async () => [],
        digest: async (reference: ImageReference) =>
          reference.tag.startsWith("sha256:") ? reference.tag : newDigests[reference.repository.split("/")[1]!]!,
        labels: async (reference: ImageReference) => {
          read.push(reference.repository);
          return labelled("1.0.1");
        },
      },
      () => 1_000,
    );
    await hub.checkAll();
    expect(read).toHaveLength(3);
    expect(
      names.filter((_name, index) => hub.resultFor(imageId(`${index}`), `example/${_name}`)?.remote === null),
    ).toHaveLength(1);
    await hub.checkAll();
    expect(read).toHaveLength(4);
    expect(names.every((_name, index) => hub.resultFor(imageId(`${index}`), `example/${_name}`)?.remote !== null)).toBe(
      true,
    );
  });
});

it.each([false, true])("keeps different tracked tags on one image independent (reverse=%s)", async (reverse) => {
  const id = imageId("a");
  const containers = [
    summary("stable", "ghcr.io/example/app:stable", id),
    summary("canary", "ghcr.io/example/app:canary", id),
  ];
  if (reverse) containers.reverse();
  const checker = new ImageUpdateChecker(
    {
      containerSummaries: async () => containers,
      inspect: async () => null,
      inspectImage: async () => ({ Id: id, RepoDigests: [`ghcr.io/example/app@${digest("1")}`] }),
    },
    {
      tags: async () => [],
      digest: async (reference) => (reference.tag === "canary" ? digest("2") : digest("1")),
      labels: async () => labelled("new"),
    },
  );
  await checker.checkAll();
  expect(checker.resultFor(id, "ghcr.io/example/app:stable")?.status).toBe("current");
  expect(checker.resultFor(id, "ghcr.io/example/app:canary")?.status).toBe("available");
});

it("deduplicates reference aliases and image inspection while isolating repository failures and late results", async () => {
  const id = imageId("a");
  let containers = [
    summary("one", "nginx", id),
    summary("alias", "docker.io/library/nginx:latest", id),
    summary("private", "private.example/app:latest", id),
  ];
  let inspected = 0;
  const asked: string[] = [];
  const checker = new ImageUpdateChecker(
    {
      containerSummaries: async () => containers,
      inspect: async () => null,
      inspectImage: async () => {
        inspected++;
        return { Id: id, RepoDigests: [`nginx@${digest("1")}`] };
      },
    },
    {
      tags: async () => [],
      digest: async (reference) => {
        asked.push(`${reference.registry}/${reference.repository}:${reference.tag}`);
        if (reference.registry === "private.example") throw new Error("refused");
        return digest("1");
      },
      labels: async () => labelled("new"),
    },
  );
  expect(await checker.checkAll()).toEqual({ images: 2, available: 0, unknown: 1 });
  expect(inspected).toBe(1);
  expect(asked).toHaveLength(2);
  expect(checker.resultFor(id, "index.docker.io/library/nginx:latest")?.status).toBe("current");
  expect(checker.resultFor(id, "private.example/app:latest")).toMatchObject({ status: "unknown", reason: "refused" });
  expect(checker.resultFor(id, `nginx@${digest("1")}`)).toBeNull();
  expect(checker.resultFor(id, id)).toBeNull();
  containers = [containers[2]!];
  await checker.checkAll();
  expect(checker.resultFor(id, "nginx")).toBeNull();
});

it("shares concurrent label reads for two tags resolving to one repository digest", async () => {
  const id = imageId("b");
  let reads = 0;
  const checker = new ImageUpdateChecker(
    {
      containerSummaries: async () => [
        summary("one", "ghcr.io/example/app:one", id),
        summary("two", "ghcr.io/example/app:two", id),
      ],
      inspect: async () => null,
      inspectImage: async () => ({ Id: id, RepoDigests: [`ghcr.io/example/app@${digest("1")}`] }),
    },
    {
      tags: async () => [],
      digest: async (reference) => (reference.tag.startsWith("sha256:") ? reference.tag : digest("2")),
      labels: async () => {
        reads++;
        return labelled("new");
      },
    },
  );
  expect((await checker.checkAll()).available).toBe(2);
  expect(reads).toBe(1);
  await checker.checkAll();
  expect(reads).toBe(1);
});

describe("a tag whose digest moved with nothing new for this machine", () => {
  const id = imageId("a");
  const reference = "redis:latest";
  const checkerWith = (configDigest: string | undefined) =>
    new ImageUpdateChecker(
      {
        containerSummaries: async () => [summary("cache", reference, id)],
        inspect: async () => null,
        inspectImage: async () => ({ Id: id, RepoDigests: [`redis@${digest("1")}`] }),
      },
      {
        tags: async () => [],
        digest: async ({ tag }) => (tag === "latest" ? digest("2") : tag),
        labels: async () => ({ ...labelled("8.2"), configDigest }),
      },
    );

  it("is no update when this platform's image is the one it runs", async () => {
    const checker = checkerWith(id);
    expect((await checker.checkAll()).available).toBe(0);
    expect(checker.resultFor(id, reference)).toMatchObject({ status: "current", remote: null });
  });

  it("is one when this platform's image differs, and what it reports carries no digest of the registry's", async () => {
    const checker = checkerWith(imageId("b"));
    await checker.checkAll();
    const result = checker.resultFor(id, reference);
    expect(result?.status).toBe("available");
    expect(result?.remote).not.toHaveProperty("configDigest");
  });

  it("stays one while the registry has not said what its image is, until a pull finds the same image", async () => {
    const checker = checkerWith(undefined);
    await checker.checkAll();
    expect(checker.resultFor(id, reference)?.status).toBe("available");
    checker.confirmCurrent(imageId("c"), reference);
    expect(checker.resultFor(id, reference)?.status).toBe("available");
    checker.confirmCurrent(id, reference);
    expect(checker.resultFor(id, reference)).toMatchObject({ status: "current", remote: null, reason: null });
  });
});

describe("a tag whose index moved for another architecture than the host's", () => {
  const id = imageId("a");
  const reference = "redis:latest";
  // One index for every host: its arm64 image is the one an arm64 host runs, its amd64 image is new.
  const configs: Record<string, string> = { arm64: id, amd64: imageId("b") };
  const checkerOn = (architecture: string | undefined) => {
    const asked: (string | null | undefined)[] = [];
    const checker = new ImageUpdateChecker(
      {
        containerSummaries: async () => [summary("cache", reference, id)],
        inspect: async () => null,
        inspectImage: async () => ({
          Id: id,
          RepoDigests: [`redis@${digest("1")}`],
          ...(architecture === undefined ? {} : { Architecture: architecture }),
        }),
      },
      {
        tags: async () => [],
        digest: async ({ tag }) => (tag === "latest" ? digest("2") : tag),
        labels: async (_reference, _digest, read) => {
          asked.push(read);
          return { ...labelled(`8.2-${read ?? "own"}`), configDigest: configs[read ?? "amd64"] };
        },
      },
    );
    return { checker, asked };
  };

  it("is no update on a host of the architecture whose image did not change, read as that architecture", async () => {
    const { checker, asked } = checkerOn("arm64");
    expect((await checker.checkAll()).available).toBe(0);
    expect(checker.resultFor(id, reference)).toMatchObject({ status: "current", remote: null });
    expect(asked).toEqual(["arm64"]);
  });

  it("is one on a host of the architecture whose image changed, with that image's labels", async () => {
    configs.arm64 = imageId("c");
    try {
      const { checker } = checkerOn("arm64");
      await checker.checkAll();
      expect(checker.resultFor(id, reference)).toMatchObject({ status: "available", remote: { version: "8.2-arm64" } });
    } finally {
      configs.arm64 = id;
    }
  });

  it("is one on a host of the other architecture, whose image is new, with its own labels", async () => {
    const { checker, asked } = checkerOn("amd64");
    await checker.checkAll();
    expect(checker.resultFor(id, reference)).toMatchObject({ status: "available", remote: { version: "8.2-amd64" } });
    expect(asked).toEqual(["amd64"]);
  });

  it("is read as the runner's own architecture for an image Docker gives none for", async () => {
    const { checker, asked } = checkerOn(undefined);
    await checker.checkAll();
    expect(asked).toEqual([null]);
    expect(checker.resultFor(id, reference)).toMatchObject({ status: "available", remote: { version: "8.2-own" } });
  });
});

describe("a newer version than the tag a container runs", () => {
  const id = imageId("a");
  // `pointsTo`: a tag's image, or null for one whose image cannot be read.
  const checkerWith = (listed: string[], pointsTo: Record<string, string | null> = {}) => {
    const listings: string[] = [];
    const checker = new ImageUpdateChecker(
      {
        containerSummaries: async () => [
          summary("one", "ghcr.io/example/app:1.2.0", id),
          summary("two", "ghcr.io/example/app:1.2.0-alpine", imageId("b")),
          summary("edge", "ghcr.io/example/app:latest", imageId("c")),
        ],
        inspect: async () => null,
        inspectImage: async (reference) => ({ Id: reference, RepoDigests: [`ghcr.io/example/app@${digest("1")}`] }),
      },
      {
        tags: async (reference) => {
          listings.push(reference.repository);
          return listed;
        },
        digest: async ({ tag }) => {
          if (pointsTo[tag] === null) throw new Error("the registry answered HTTP 404");
          return pointsTo[tag] ?? (tag.startsWith("sha256:") ? tag : digest("1"));
        },
        labels: async () => labelled("new"),
      },
    );
    return { checker, listings };
  };

  it("is the newest tag of the same line, read from one listing of the repository", async () => {
    const { checker, listings } = checkerWith(["1.2.0", "1.3.0", "1.10.1", "2.0.0-rc1", "1.3.0-alpine", "latest"], {
      "1.10.1": digest("3"),
      "1.3.0-alpine": digest("4"),
    });

    await checker.checkAll();

    expect(listings).toEqual(["example/app"]);
    expect(checker.resultFor(id, "ghcr.io/example/app:1.2.0")?.newerTag).toBe("1.10.1");
    expect(checker.resultFor(imageId("b"), "ghcr.io/example/app:1.2.0-alpine")?.newerTag).toBe("1.3.0-alpine");
    expect(checker.resultFor(imageId("c"), "ghcr.io/example/app:latest")?.newerTag).toBeUndefined();
  });

  it("is none when the newer tag is the very image it runs", async () => {
    const { checker } = checkerWith(["1.2.0", "1.2.1"], { "1.2.1": digest("1") });

    await checker.checkAll();

    expect(checker.resultFor(id, "ghcr.io/example/app:1.2.0")?.newerTag).toBeUndefined();
  });

  it("is none when a newer tag is the very image it runs, whatever lower tags there are", async () => {
    const { checker } = checkerWith(["1.2.0", "1.2.5", "1.3.0"], { "1.3.0": digest("1"), "1.2.5": digest("3") });

    await checker.checkAll();

    expect(checker.resultFor(id, "ghcr.io/example/app:1.2.0")?.newerTag).toBeUndefined();
  });

  it("is none while the newest tag's image cannot be read, rather than a lower tag", async () => {
    const { checker } = checkerWith(["1.2.0", "1.2.5", "1.3.0"], { "1.3.0": null, "1.2.5": digest("3") });

    await checker.checkAll();

    expect(checker.resultFor(id, "ghcr.io/example/app:1.2.0")?.newerTag).toBeUndefined();
  });

  const slack = REGISTRY.newerTagBuildSlackMilliseconds;
  const before = (date: string, milliseconds: number) => new Date(Date.parse(date) - milliseconds).toISOString();
  const day = "2026-11-24T00:00:00Z";

  // Each newer tag's build date, or null for one whose build date cannot be read in this check.
  it.each<[string, string, Record<string, string | null>, string | undefined]>([
    // A date-named tag reads as later than 1.11.1, but is a build from April.
    ["1.11.1", "2026-11-26", { "1.11.0": "2026-11-01", "2026.04.20": "2026-04-20" }, undefined],
    // Named after the Ubuntu beneath them, years-old builds read as later than 5.3.1.
    ["5.3.1", "2026-11-24", { "20.04.1": "2021-11-29", "14.3.9": "2022-01-06" }, undefined],
    ["5.3.1", "2026-11-24", { "20.04.1": "2021-11-29", "14.3.9": "2022-01-06", "5.3.2": "2026-12-01" }, "5.3.2"],
    ["v3.41.3", "2026-11-24", { "v3.41.4": "2026-12-01", "3.41.5": "2026-12-02" }, "v3.41.4"],
    [
      "2.1.0-stable",
      "2026-11-24",
      { "2.1.1-stable": "2026-12-01", "2.1.1": "2026-12-01", "2.1.1-rootless": "2026-12-01" },
      "2.1.1-stable",
    ],
    // Lines rebuilt together: the older line finished last, seconds after the newer ones.
    [
      "16-alpine",
      "2026-11-18T21:32:50Z",
      { "17-alpine": "2026-11-18T21:32:20Z", "18-alpine": "2026-11-18T21:31:26Z" },
      "18-alpine",
    ],
    [
      "v2.11.64",
      "2026-11-23T19:37:10Z",
      { "v3.7.20": "2026-11-23T19:37:07Z", "v3.8.0": "2026-11-23T19:37:01Z" },
      "v3.8.0",
    ],
    // An old line's patch after the newer line's last release, by as much as the slack and by a moment more.
    ["1.9.5", day, { "2.0.0": before(day, slack) }, "2.0.0"],
    ["1.9.5", day, { "2.0.0": before(day, slack + 1) }, undefined],
    // A build date that cannot be read leaves the tag to decide, never a lower tag.
    ["5.3.1", "2026-11-24", { "20.04.1": null, "5.3.2": "2026-12-01" }, "20.04.1"],
    // A running image that says nothing of its build: the tag decides.
    ["5.3.1", "", { "20.04.1": "2021-11-29" }, "20.04.1"],
  ])("from %s built %s, among %j, is %s", async (current, built, builds, expected) => {
    const pointsTo = new Map(Object.keys(builds).map((tag, index) => [tag, digest(String(index + 2))]));
    const builtOn = new Map(Object.entries(builds).map(([tag, date]) => [pointsTo.get(tag)!, date]));
    const reference = `ghcr.io/example/app:${current}`;
    const checker = new ImageUpdateChecker(
      {
        containerSummaries: async () => [summary("app", reference, id)],
        inspect: async () => null,
        inspectImage: async (image) => ({
          Id: image,
          RepoDigests: [`ghcr.io/example/app@${digest("1")}`],
          Created: built,
        }),
      },
      {
        tags: async () => [current, ...pointsTo.keys()],
        digest: async ({ tag }) => pointsTo.get(tag) ?? digest("1"),
        labels: async (_reference, asked) => {
          const date = builtOn.get(asked);
          if (date === null) throw new Error("the registry answered HTTP 429");
          return { ...labelled("new"), createdAt: date === undefined ? null : Date.parse(date) };
        },
      },
    );

    await checker.checkAll();

    expect(checker.resultFor(id, reference)?.newerTag).toBe(expected);
  });
});

describe("ImageUpdateChecker, for images no check has seen yet", () => {
  it("checks only those, once the first check ran, and a check begun before keeps what they found", async () => {
    let now = 1_000;
    let summaries = [summary("web", "nginx", imageId("a"))];
    let held: Promise<void> | null = null;
    const asked: string[] = [];
    // What each tag points to now: nginx's has moved on to a newer image.
    const pointsTo: Record<string, string> = { "library/nginx": digest("2"), "library/redis": digest("3") };
    const images = new Map<string, ImageDetails>([
      [imageId("a"), { Id: imageId("a"), RepoDigests: [`nginx@${digest("1")}`] }],
      [imageId("b"), { Id: imageId("b"), RepoDigests: [`nginx@${digest("2")}`] }],
      [imageId("c"), { Id: imageId("c"), RepoDigests: [`redis@${digest("3")}`] }],
    ]);
    const checker = new ImageUpdateChecker(
      {
        containerSummaries: async () => {
          const listed = summaries;
          await held;
          return listed;
        },
        inspect: async () => null,
        inspectImage: async (reference) => images.get(reference) ?? null,
      },
      {
        tags: async () => [],
        digest: async (reference: ImageReference) => {
          asked.push(reference.repository);
          return reference.tag.startsWith("sha256:") ? reference.tag : pointsTo[reference.repository]!;
        },
        labels: async () => labelled("2.1.0"),
      },
      () => now,
    );

    // Before the first check every image is new: that check sees to them all.
    expect(await checker.checkNew()).toBe(false);
    expect(asked).toEqual([]);
    await checker.checkAll();
    expect(checker.resultFor(imageId("a"), "nginx")?.status).toBe("available");

    // Made again on the newer image: checked at once, and only it.
    now = 2_000;
    summaries = [summary("web", "nginx", imageId("b"))];
    asked.length = 0;
    expect(await checker.checkNew()).toBe(true);
    expect(asked).toEqual(["library/nginx"]);
    expect(checker.resultFor(imageId("b"), "nginx")).toMatchObject({ status: "current", checkedAt: 2_000 });
    expect(await checker.checkNew()).toBe(false);
    expect(asked).toEqual(["library/nginx"]);

    // A check that listed the containers before another one came keeps what was found for it meanwhile.
    let release!: () => void;
    held = new Promise((resolve) => {
      release = resolve;
    });
    now = 3_000;
    const everything = checker.checkAll();
    held = null;
    summaries = [summary("web", "nginx", imageId("b")), summary("cache", "redis", imageId("c"))];
    now = 4_000;
    expect(await checker.checkNew()).toBe(true);
    release();
    await everything;
    expect(checker.resultFor(imageId("c"), "redis")).toMatchObject({ status: "current", checkedAt: 4_000 });
    expect(checker.resultFor(imageId("a"), "nginx")).toBeNull();
  });
});

it("tells after each batch of a check but its last, so its first answers show while the rest are still asked", async () => {
  const containers = Array.from({ length: REGISTRY.concurrency * 2 + 1 }, (_, index) =>
    summary(`app${index}`, `ghcr.io/example/app${index}:1`, `sha256:${String(index).padStart(64, "0")}`),
  );
  const answeredWhenTold: number[] = [];
  const answered = () => containers.filter(({ ImageID, Image }) => checker.resultFor(ImageID, Image!) !== null).length;
  const checker = new ImageUpdateChecker(
    {
      containerSummaries: async () => containers,
      inspect: async () => null,
      inspectImage: async (reference) => ({ Id: reference, RepoDigests: [`${reference}@${digest("1")}`] }),
    },
    { tags: async () => [], digest: async () => digest("1"), labels: async () => labelled("1") },
    Date.now,
    null,
    () => answeredWhenTold.push(answered()),
  );
  await checker.checkAll();
  expect(answeredWhenTold).toEqual([REGISTRY.concurrency, REGISTRY.concurrency * 2]);
  expect(answered()).toBe(containers.length);
});
