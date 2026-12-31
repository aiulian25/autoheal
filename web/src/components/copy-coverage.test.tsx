import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath, type CheckpointExceptionView, type ContainerView } from "../../../src/shared/api.js";
import type { MountCoverage } from "../../../src/shared/protocol.js";
import { CopyCoverage } from "./copy-coverage.js";

const container = { hostId: "h1", name: "manager", hostLabel: "Alder" } as ContainerView;
const PATH = apiPath(API_ROUTES.checkpointExceptions, { hostId: "h1", containerName: "manager" });
const OWN: MountCoverage = {
  target: "/app/data",
  source: "/srv/docker/manager/data",
  sharedWith: [],
  sharedWithCount: 0,
  holdsOwn: [],
  leftOut: false,
};
const SHARED: MountCoverage = {
  target: "/srv/docker",
  source: "/srv/docker",
  sharedWith: ["Wiki", "Blog"],
  sharedWithCount: 2,
  holdsOwn: ["/app/data"],
  leftOut: false,
};
const REVIEWED: CheckpointExceptionView = {
  target: "/srv/docker",
  source: "/srv/docker",
  kind: "shared_directory",
  reviewedBy: "admin",
  reviewedAt: Date.now() - 60_000,
};

// The dashboard's own list of what was reviewed, which a review adds to and a withdrawal takes from.
function serve(reviewed: CheckpointExceptionView[]) {
  let kept = reviewed;
  const sent: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") sent.push({ method, url, body: init?.body == null ? null : JSON.parse(String(init.body)) });
      if (method === "PUT") kept = [...kept, { ...REVIEWED, ...(JSON.parse(String(init!.body)) as object) }];
      if (method === "DELETE") kept = [];
      return new Response(JSON.stringify(kept), { headers: { "content-type": "application/json" } });
    }),
  );
  return sent;
}
const show = (coverage: MountCoverage[]) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CopyCoverage container={container} coverage={coverage} />
    </QueryClientProvider>,
  );
const rowOf = (target: string) => screen.getByText(new RegExp(`^${target} ←`)).closest("li")!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows what a copy covers, and which directory holds other apps' data and waits for a review", async () => {
  serve([]);
  show([OWN, SHARED]);

  const own = rowOf("/app/data");
  expect(within(own).getByText("Copied: its own data.")).toBeTruthy();
  // Its own data is never offered to be left out whole: only its sockets and named pipes may be.
  expect(within(own).queryByRole("button", { name: "Review" })).toBeNull();
  expect(
    within(own).getByRole("button", { name: /^Leave the sockets and named pipes in \/app\/data out/ }),
  ).toBeTruthy();
  // A directory that holds other apps' data is reviewed whole or not at all.
  expect(within(rowOf("/srv/docker")).queryByRole("button", { name: /sockets and named pipes/ })).toBeNull();

  const shared = rowOf("/srv/docker");
  expect(within(shared).getByText(/^Also holds the data of 2 other containers \(Wiki, Blog\)\./)).toBeTruthy();
  expect(within(shared).getByText(/a version change waits until you have reviewed this/)).toBeTruthy();
  expect(await within(shared).findByRole("button", { name: "Review" })).toBeTruthy();
});

it("leaves a directory out only on a yes that says what goes, who else's data it holds and what stays copied", async () => {
  const sent = serve([]);
  show([OWN, SHARED]);
  fireEvent.click(await within(rowOf("/srv/docker")).findByRole("button", { name: "Review" }));

  const question = screen.getByRole("group", { name: "Leave /srv/docker out of copies?" });
  expect(within(question).getByText("no longer copied aside, and never put back: /srv/docker")).toBeTruthy();
  expect(within(question).getByText("holds the data of 2 other containers: Wiki, Blog")).toBeTruthy();
  expect(within(question).getByText("still copied: its own data at /app/data")).toBeTruthy();
  expect(within(question).getByRole("note").textContent).toContain("Autoheal cannot put them back");
  fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
  expect(sent).toEqual([]);

  fireEvent.click(within(rowOf("/srv/docker")).getByRole("button", { name: "Review" }));
  fireEvent.click(
    within(screen.getByRole("group", { name: "Leave /srv/docker out of copies?" })).getByRole("button", {
      name: "Leave it out of copies",
    }),
  );
  // That very mount, by where it is mounted and from where, and nothing more.
  await waitFor(() =>
    expect(sent).toEqual([
      { method: "PUT", url: PATH, body: { target: "/srv/docker", source: "/srv/docker", kind: "shared_directory" } },
    ]),
  );
  // Until its runner has heard, it says so plainly.
  expect(
    await within(rowOf("/srv/docker")).findByText(/^Reviewed: left out of copies once its host's runner/),
  ).toBeTruthy();
});

it("takes no review of the mount once another source is mounted at its place, and asks again", async () => {
  // Reviewed when /srv/docker was mounted there; another directory is mounted at the same place now.
  const moved: MountCoverage = { ...SHARED, source: "/srv/other" };
  const sent = serve([REVIEWED]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const at = (coverage: MountCoverage[]) => (
    <QueryClientProvider client={client}>
      <CopyCoverage container={container} coverage={coverage} />
    </QueryClientProvider>
  );
  const view = render(at([OWN, moved]));
  expect(await within(rowOf("/srv/docker")).findByRole("button", { name: "Review" })).toBeTruthy();
  expect(within(rowOf("/srv/docker")).queryByText(/^Reviewed/)).toBeNull();

  // Asked about while /srv/other is there, and the source moves again before the yes: that yes is asked anew.
  fireEvent.click(within(rowOf("/srv/docker")).getByRole("button", { name: "Review" }));
  expect(screen.getByRole("group", { name: "Leave /srv/docker out of copies?" })).toBeTruthy();
  view.rerender(at([OWN, { ...SHARED, source: "/srv/third" }]));
  expect(await within(rowOf("/srv/docker")).findByRole("button", { name: "Review" })).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Leave /srv/docker out of copies?" })).toBeNull();

  fireEvent.click(within(rowOf("/srv/docker")).getByRole("button", { name: "Review" }));
  fireEvent.click(
    within(screen.getByRole("group", { name: "Leave /srv/docker out of copies?" })).getByRole("button", {
      name: "Leave it out of copies",
    }),
  );
  await waitFor(() =>
    expect(sent).toEqual([
      { method: "PUT", url: PATH, body: { target: "/srv/docker", source: "/srv/third", kind: "shared_directory" } },
    ]),
  );
});

it("says who reviewed one that is left out, that its own data inside is still copied, and covers it again", async () => {
  const sent = serve([REVIEWED]);
  show([OWN, { ...SHARED, leftOut: true }]);

  const shared = rowOf("/srv/docker");
  expect(await within(shared).findByText(/^Left out of copies and never put back: reviewed by admin/)).toBeTruthy();
  expect(within(shared).getByText(/Its own data inside it is still copied: \/app\/data\./)).toBeTruthy();
  expect(within(shared).queryByRole("button", { name: "Review" })).toBeNull();

  fireEvent.click(within(shared).getByRole("button", { name: "Cover /srv/docker again" }));
  await waitFor(() =>
    expect(sent).toEqual([
      { method: "DELETE", url: `${PATH}?target=%2Fsrv%2Fdocker&kind=shared_directory`, body: null },
    ]),
  );
  expect(await within(rowOf("/srv/docker")).findByRole("button", { name: "Review" })).toBeTruthy();
});

it("leaves an app's sockets and named pipes out only on its own yes, which says every file is still copied", async () => {
  const sent = serve([]);
  show([OWN]);
  const own = rowOf("/app/data");
  fireEvent.click(within(own).getByRole("button", { name: /^Leave the sockets and named pipes in \/app\/data out/ }));

  const question = screen.getByRole("group", { name: "Leave the sockets and named pipes in /app/data out of copies?" });
  expect(within(question).getByText("still copied: every file, folder and link in it")).toBeTruthy();
  expect(within(question).getByRole("note").textContent).toContain("A device among its files is never left out");
  fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
  expect(sent).toEqual([]);

  fireEvent.click(within(own).getByRole("button", { name: /^Leave the sockets and named pipes in \/app\/data out/ }));
  fireEvent.click(screen.getByRole("button", { name: "Leave them out of copies" }));
  await waitFor(() =>
    expect(sent).toEqual([
      {
        method: "PUT",
        url: PATH,
        body: { target: "/app/data", source: "/srv/docker/manager/data", kind: "runtime_objects" },
      },
    ]),
  );
  expect(
    await within(rowOf("/app/data")).findByText(/^Reviewed: its sockets and named pipes are left out once/),
  ).toBeTruthy();
});

it("says who reviewed the sockets and pipes its runner now leaves out, and stops leaving them out on a click", async () => {
  const sent = serve([{ ...REVIEWED, target: "/app/data", source: OWN.source, kind: "runtime_objects" }]);
  show([{ ...OWN, leavesRuntimeObjects: true }]);
  const own = rowOf("/app/data");
  expect(
    await within(own).findByText(/^Its sockets and named pipes are left out of copies: reviewed by admin/),
  ).toBeTruthy();
  // The mount itself is still copied.
  expect(within(own).getByText("Copied: its own data.")).toBeTruthy();

  fireEvent.click(
    within(own).getByRole("button", { name: /^Stop leaving the sockets and named pipes in \/app\/data/ }),
  );
  await waitFor(() =>
    expect(sent).toEqual([{ method: "DELETE", url: `${PATH}?target=%2Fapp%2Fdata&kind=runtime_objects`, body: null }]),
  );
});

it("says a reviewed mount is copied all the same once no other app's data lies in it, and shows nothing without mounts", async () => {
  serve([REVIEWED]);
  show([{ ...SHARED, sharedWith: [], sharedWithCount: 0 }]);
  expect(await screen.findByText(/^Reviewed once, but no other app's data lies in it now/)).toBeTruthy();
  cleanup();

  serve([]);
  show([]);
  expect(screen.queryByRole("region", { name: "What is copied aside before a version change" })).toBeNull();
});
