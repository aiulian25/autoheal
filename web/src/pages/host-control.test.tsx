import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type JobView } from "../../../src/shared/api.js";
import { HostControl } from "./host-control.js";
import { CONTROL, alder, controlView, serve, show, sent } from "../test-support/host-table.js";

// The terminal draws on a canvas jsdom lacks: in its place, what the row shows of it and its close button.
vi.mock("../components/shell-terminal.js", () => ({
  ContainerTerminal: ({ containerName, onClose }: { containerName: string; onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      {`Close the shell in ${containerName}`}
    </button>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// A host whose only clean-up so far is this scheduled one.
const only = (scheduled: JobView) => ({
  scheduled: { ...scheduled, id: "j1", action: "prune_images", taskId: null, output: null } as JobView,
  nightly: null,
  networks: null,
  fullDisk: null,
  recent: [],
});

describe("what Autoheal may do on a host", () => {
  it("says when the host only watches, and saves each answer at once", async () => {
    const fetch = serve({
      [CONTROL]: controlView(),
      [`PUT ${CONTROL}`]: controlView({ restartDefault: "restart" }),
    });
    show(<HostControl host={alder(true)} />);

    expect(await screen.findByText(/This host's .env keeps DRY_RUN on/)).toBeTruthy();
    const dies = screen.getByRole("radiogroup", { name: "When a container dies" });
    expect((within(dies).getByRole("radio", { name: /Ask me every time/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dies).getByRole("radio", { name: /Restart it, within the guard/ }));
    await sent(fetch, CONTROL, "PUT", { restartDefault: "restart" });
    expect(await screen.findByText("Saved")).toBeTruthy();

    // The two questions are apart: a safe new image can go in while a dying container waits for a person.
    const image = screen.getByRole("radiogroup", { name: "When a new image is out" });
    fireEvent.click(within(image).getByRole("radio", { name: /Apply it if Ollama calls it safe/ }));
    await sent(fetch, CONTROL, "PUT", { updateDefault: "apply" });

    // Or neither: only being told when one dies, and never updating.
    fireEvent.click(within(dies).getByRole("radio", { name: "Only tell me" }));
    await sent(fetch, CONTROL, "PUT", { restartDefault: "tell" });
    fireEvent.click(within(image).getByRole("radio", { name: "Never update" }));
    await sent(fetch, CONTROL, "PUT", { updateDefault: "never" });
  });

  it("says when unused images go next, and what went last", async () => {
    const last = { status: "succeeded", outcome: "Removed 3 images (24 MB).", createdAt: Date.now() } as JobView;
    const inTwoDays = Date.now() + 2 * 24 * 60 * 60 * 1000;
    serve({ [CONTROL]: controlView({ imageCleanup: "weekly", nextCleanupAt: inTwoDays, cleanups: only(last) }) });
    show(<HostControl host={alder(false)} />);

    expect(await screen.findByText(/^Next run \w+day\. Images still in use are always kept\.$/)).toBeTruthy();
    expect(screen.getByLabelText(/Also clear Docker's build cache/)).toBeTruthy();
    expect(screen.getByText(/Removed 3 images \(24 MB\)\./)).toBeTruthy();
    expect(screen.getByText("The image an update replaced is kept for 3 days, then removed at night.")).toBeTruthy();
  });

  it("keeps each kind of clean-up on its own line, so a nightly removal or a full disk never hides the schedule's", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const job = (id: string, action: string, daysAgo: number, outcome: string, taskId: string | null = null) =>
      ({
        id,
        action,
        status: "succeeded",
        taskId,
        outcome,
        output: `unused ${id}`,
        createdAt: Date.now() - daysAgo * DAY,
        completedAt: Date.now() - daysAgo * DAY,
      }) as JobView;
    const sunday = job("sun", "prune_images", 5, "Removed 1 image (324 MB). Cleared 0 kB of build cache.");
    const monday = job("mon", "remove_images", 4, "Removed 3 images (5.2 GB).");
    const friday = job("fri", "remove_images", 0, "Removed 1 image (2.8 GB).");
    const full = job("disk", "prune_images", 2, "No image was unused.", "task-disk");
    const networks = job("net", "remove_networks", 5, "Removed wiki_default.");
    const cleanups = {
      scheduled: sunday,
      nightly: friday,
      networks,
      fullDisk: full,
      recent: [friday, full, monday, sunday, networks],
    };
    serve({ [CONTROL]: controlView({ imageCleanup: "weekly", cleanups }) });
    show(<HostControl host={alder(false)} />);

    const history = await screen.findByRole("region", { name: "What the clean-ups last did" });
    const lines = within(history).getAllByRole("listitem");
    // The four kinds first, in a fixed order; Sunday's run stays, with its cache result, beside Friday's removal.
    expect(lines.slice(0, 4).map((line) => line.textContent)).toEqual([
      expect.stringMatching(/^Scheduled clean-up.*Removed 1 image \(324 MB\)\. Cleared 0 kB of build cache\.$/),
      expect.stringMatching(/^Replaced images, at night.*Removed 1 image \(2\.8 GB\)\.$/),
      expect.stringMatching(/^Networks left behind.*Removed wiki_default\.$/),
      expect.stringMatching(/^At once, for a full disk.*No image was unused\.$/),
    ]);
    // Monday's removal, no longer the last of its kind, is still there to look back to, with what it counted.
    const earlier = within(history).getByText("Look back over the last 5").closest("details")!;
    expect(within(earlier).getByText(/Removed 3 images \(5\.2 GB\)\./)).toBeTruthy();
    expect(within(earlier).getByText("unused mon")).toBeTruthy();
    expect(within(history).getByRole("link", { name: "Who asked for each is in Activity" })).toBeTruthy();
  });

  it("says when the schedule's last window closed without a finished clean-up, how often it tried, and what the last try said", async () => {
    const lastSunday = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const outcome = "Partly done. Removed 1 of 2 images that were unused (listed at 8 MB).";
    const missedCleanup = { opensAt: lastSunday, attempts: 3, lastOutcome: outcome };
    serve({ [CONTROL]: controlView({ imageCleanup: "weekly", missedCleanup }) });
    show(<HostControl host={alder(false)} />);

    const missed = await screen.findByRole("alert");
    expect(missed.textContent).toMatch(/^The window on \w+day closed without a finished clean-up, after 3 tries\./);
    expect(missed.textContent).toContain(`The last try said: ${outcome}`);
    cleanup();

    // No try at all: the host could not act.
    serve({
      [CONTROL]: controlView({
        imageCleanup: "weekly",
        missedCleanup: { opensAt: lastSunday, attempts: 0, lastOutcome: null },
      }),
    });
    show(<HostControl host={alder(false)} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /passed without a clean-up: this host was offline, only watching, or could not act\.$/,
    );
  });

  it("says so when no clean-up has run yet", async () => {
    expect(screen.queryByRole("alert")).toBeNull();
    serve({ [CONTROL]: controlView({ imageCleanup: "weekly" }) });
    show(<HostControl host={alder(false)} />);
    expect(await screen.findByText("None has run on this host yet.")).toBeTruthy();
  });

  it("shows a clean-up that did not all go through as a warning, in the job's own words", async () => {
    const outcome =
      "Partly done. Removed 9 of 10 images that were unused (2.1 GB). Docker refused 1 image: in use again, or needed by another.";
    const last = { status: "failed", outcome, createdAt: Date.now() } as JobView;
    serve({ [CONTROL]: controlView({ imageCleanup: "weekly", cleanups: only(last) }) });
    show(<HostControl host={alder(false)} />);

    const line = await screen.findByRole("status");
    expect(line.textContent).toContain(outcome);
    expect(line.className).toContain("text-warning");
  });

  it.each([
    ["with the clean-up off", controlView({ imageCleanup: "off" }), alder(false), /^Unused images stay/],
    ["while the host only watches", controlView({ imageCleanup: "weekly" }), alder(true), /^Nothing is removed/],
  ])("promises no removal %s", async (_when, view, host, said) => {
    serve({ [CONTROL]: view });
    show(<HostControl host={host} />);
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByText(/an update replaced/)).toBeNull();
  });
});
