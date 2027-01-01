import { describe, expect, it } from "vitest";
import { coverageOf, isUnreviewedShared, type NeighbourData } from "./data-coverage.js";
import type { DataMount } from "./volume-checkpoints.js";

const bind = (source: string, target: string): DataMount => ({ type: "bind", source, target });
// A management container: its own data, the folder of every project mounted whole, and a named volume.
const OWN = bind("/srv/docker/manager/data", "/app/data");
const PROJECTS = bind("/srv/docker", "/srv/docker");
const CACHE: DataMount = { type: "volume", source: "manager-cache", target: "/cache" };
const MANAGER = [OWN, PROJECTS, CACHE];
const neighbour = (name: string, project: string | null, ...mounts: DataMount[]): NeighbourData => ({
  name,
  project,
  mounts,
});
const WIKI = neighbour("Wiki", "wiki", bind("/srv/docker/wiki/data", "/data"));
const BLOG = neighbour("Blog", "blog", bind("/srv/docker/blog/content", "/content"));
const byTarget = (coverage: ReturnType<typeof coverageOf>) =>
  Object.fromEntries(coverage.map((mount) => [mount.target, mount]));

describe("what a copy of a container's data covers", () => {
  it("tells the app's own data from a directory other apps keep theirs in, and covers both until a person says otherwise", () => {
    const coverage = byTarget(coverageOf(MANAGER, "manager", [WIKI, BLOG], []));

    expect(coverage["/srv/docker"]).toMatchObject({
      sharedWith: ["Wiki", "Blog"],
      sharedWithCount: 2,
      holdsOwn: ["/app/data"],
      leftOut: false,
    });
    // Its own data lies inside that directory, and is its own all the same; so is a volume.
    expect(coverage["/app/data"]).toMatchObject({ sharedWith: [], sharedWithCount: 0, leftOut: false });
    expect(coverage["/cache"]).toMatchObject({ sharedWith: [], leftOut: false });
    expect(coverageOf(MANAGER, "manager", [WIKI, BLOG], []).filter(isUnreviewedShared)).toHaveLength(1);
  });

  it("leaves out only the very mount a person reviewed, by where it is mounted and from where", () => {
    const reviewed = [{ target: "/srv/docker", source: "/srv/docker", kind: "shared_directory" as const }];
    const coverage = byTarget(coverageOf(MANAGER, "manager", [WIKI], reviewed));
    expect(coverage["/srv/docker"]!.leftOut).toBe(true);
    expect(coverage["/app/data"]!.leftOut).toBe(false);
    expect(coverageOf(MANAGER, "manager", [WIKI], reviewed).filter(isUnreviewedShared)).toEqual([]);

    // The same place in the container, now from another folder of the host: not what was reviewed.
    const moved = [OWN, bind("/mnt/other", "/srv/docker"), CACHE];
    const elsewhere = neighbour("Wiki", "wiki", bind("/mnt/other/wiki", "/data"));
    expect(byTarget(coverageOf(moved, "manager", [elsewhere], reviewed))["/srv/docker"]!.leftOut).toBe(false);
  });

  it("never leaves out the app's own data, or anything that holds no other app's, whatever was reviewed", () => {
    const everything = MANAGER.map(({ target, source }) => ({ target, source, kind: "shared_directory" as const }));
    // Nobody else's data lies in the directory any more: it is covered again.
    expect(coverageOf(MANAGER, "manager", [], everything).map(({ leftOut }) => leftOut)).toEqual([false, false, false]);
    const coverage = byTarget(coverageOf(MANAGER, "manager", [WIKI], everything));
    expect(coverage["/app/data"]!.leftOut).toBe(false);
    expect(coverage["/cache"]!.leftOut).toBe(false);
  });

  it("counts only another app's data strictly inside: not its own app's containers, the same folder, or a like-named one", () => {
    const worker = neighbour("manager-worker", "manager", bind("/srv/docker/manager/jobs", "/jobs"));
    const sameFolder = neighbour("Mirror", "mirror", bind("/srv/docker", "/mirror"));
    const likeNamed = neighbour("Other", "other", bind("/srv/docker-two/app", "/app"));
    const volumeUser = neighbour("Cache", "cache", { type: "volume", source: "manager-cache", target: "/c" });
    const coverage = byTarget(coverageOf(MANAGER, "manager", [worker, sameFolder, likeNamed, volumeUser], []));
    expect(coverage["/srv/docker"]!.sharedWithCount).toBe(0);
    expect(coverage["/cache"]!.sharedWithCount).toBe(0);

    // A container started without Compose belongs to no app: any other container's data inside counts.
    expect(byTarget(coverageOf(MANAGER, null, [worker], []))["/srv/docker"]!.sharedWith).toEqual(["manager-worker"]);
  });

  // FIX-259: another app's named volume, by the folder Docker keeps it in; the app's own nested data as before.
  it("counts another app's named volume inside a bound folder by where Docker keeps it, beside its own nested data", () => {
    const docker = bind("/var/lib/docker/volumes", "/volumes");
    const ownInside = bind("/var/lib/docker/volumes/manager_data/_data", "/app/data");
    const wiki = { ...neighbour("Wiki", "wiki"), volumeFolders: ["/var/lib/docker/volumes/wiki_data/_data"] };
    const sibling = {
      ...neighbour("worker", "manager"),
      volumeFolders: ["/var/lib/docker/volumes/manager_jobs/_data"],
    };

    const coverage = byTarget(coverageOf([docker, ownInside], "manager", [wiki, sibling], []));

    expect(coverage["/volumes"]).toMatchObject({ sharedWith: ["Wiki"], holdsOwn: ["/app/data"], leftOut: false });
    expect(coverage["/app/data"]).toMatchObject({ sharedWithCount: 0 });
  });

  it("leaves the sockets and pipes out of a mount a person reviewed for that, and of no mount left out whole", () => {
    const sockets = (target: string, source: string) => ({ target, source, kind: "runtime_objects" as const });
    const reviewed = [
      sockets("/app/data", "/srv/docker/manager/data"),
      sockets("/srv/docker", "/srv/docker"),
      { target: "/srv/docker", source: "/srv/docker", kind: "shared_directory" as const },
    ];
    const coverage = byTarget(coverageOf(MANAGER, "manager", [WIKI], reviewed));
    expect(coverage["/app/data"]).toMatchObject({ leftOut: false, leavesRuntimeObjects: true });
    // Left out whole: nothing of it is copied to leave them out of.
    expect(coverage["/srv/docker"]).toMatchObject({ leftOut: true, leavesRuntimeObjects: false });
    expect(coverage["/cache"]).toMatchObject({ leftOut: false, leavesRuntimeObjects: false });

    // One review is not the other: a review of its sockets never leaves a directory out, nor the reverse.
    const onlySockets = byTarget(coverageOf(MANAGER, "manager", [WIKI], [sockets("/srv/docker", "/srv/docker")]));
    expect(onlySockets["/srv/docker"]).toMatchObject({ leftOut: false, leavesRuntimeObjects: true });
    const moved = byTarget(coverageOf(MANAGER, "manager", [], [sockets("/app/data", "/mnt/elsewhere")]));
    expect(moved["/app/data"]!.leavesRuntimeObjects).toBe(false);
  });

  it("names the first twenty it is shared with, and counts them all", () => {
    const many = Array.from({ length: 31 }, (_unused, index) =>
      neighbour(`app-${index}`, `p${index}`, bind(`/srv/docker/app-${index}/data`, "/data")),
    );
    const shared = byTarget(coverageOf(MANAGER, "manager", many, []))["/srv/docker"]!;
    expect(shared.sharedWith).toHaveLength(20);
    expect(shared.sharedWithCount).toBe(31);
  });
});
