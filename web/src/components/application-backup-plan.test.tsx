import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import { openBand } from "../test-support/confirm-band.js";
import {
  APPLICATION_BACKUP_FAILURE,
  type ApplicationBackupRun,
  type ApplicationBackupsView,
  type ApplicationBootEvidence,
  type BootDrillRecipe,
} from "../../../src/shared/application-backups.js";
import { APPLICATION_BACKUP_FORM, TEXT } from "../constants.js";
import { ApplicationBackupPlans } from "./application-backup-plan.js";
let client: QueryClient;
afterEach(() => {
  cleanup();
  client?.clear();
  vi.unstubAllGlobals();
});
const host = "c808b03c-4d00-4af2-ad9c-ee271e5ad4de",
  plan = "a2a88f1e-521c-4cab-b197-09029cc66f02",
  artifact = "7a839674-09e2-46de-b266-dbd0413ca29c",
  preview = "0519f0be-b1fd-4e75-a1cb-3061c3898d68",
  dropped = "5d1f0c3a-6b2e-4f8a-9c7d-2e4b6a8c0f13";
// How the writer review ends: the runner's report, unless the dashboard ended it first.
const reviewed: Pick<ApplicationBackupRun, "status" | "result" | "failure"> = {
  status: "succeeded",
  result: {
    id: preview,
    artifactId: artifact,
    ok: true,
    message: "Complete writer group",
    writers: ["app", "worker"],
    stopped: [],
    fingerprint: "a".repeat(64),
  },
  failure: null,
};
function show(
  review = reviewed,
  runs: ApplicationBackupRun[] = [],
  boot: {
    recipe?: BootDrillRecipe | null;
    imageId?: string | null;
    verifiedAt?: number | null;
    restorable?: boolean;
    retained?: boolean;
    releasable?: boolean;
    payloadBytes?: number | null;
    status?: ApplicationBackupsView["artifacts"][number]["status"];
  } = {},
) {
  const value: ApplicationBackupsView = {
    available: true,
    sourceBytes: 33554432,
    payloadBytes: 35651584,
    plans: [
      {
        id: plan,
        hostId: host,
        revision: 1,
        definition: {
          version: 1,
          name: "Shared app",
          containerName: "app",
          consistency: "coordinated-clean-stop",
          exclusiveDockerWriters: true,
          sqlite: null,
          intervalHours: null,
          retain: 3,
          bootDrill: boot.recipe ?? null,
        },
        enabled: true,
        nextDueAt: null,
      },
    ],
    runs,
    artifacts: [
      {
        id: artifact,
        planId: plan,
        hostId: host,
        status: boot.status ?? "ready",
        createdAt: Date.now(),
        payloadBytes: boot.payloadBytes === undefined ? 200 : boot.payloadBytes,
        verifiedAt: Date.now(),
        lastDrillAt: Date.now(),
        bootVerifiedAt: boot.verifiedAt ?? null,
        imageId: boot.imageId ?? null,
        retained: boot.retained ?? false,
        releasable: boot.releasable ?? false,
        restorable: boot.restorable ?? true,
      },
    ],
  };
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    let body: unknown = value;
    if (url === API_ROUTES.hosts) body = [{ id: host, label: "Alder" }];
    else if (url.endsWith("prepare-restore")) {
      body = { id: preview };
      value.runs.push({
        id: preview,
        planId: plan,
        hostId: host,
        operation: "preview",
        artifactId: artifact,
        createdAt: Date.now(),
        finishedAt: Date.now(),
        ...review,
      });
    } else if (options?.method === "POST") body = { id: "accepted" };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ApplicationBackupPlans />
    </QueryClientProvider>,
  );
  return fetch;
}
it("requires a fresh writer review and explicit data replacement approval", async () => {
  const fetch = show();
  fireEvent.click(await screen.findByRole("button", { name: "Review live restore" }));
  await screen.findByText("worker");
  const restore = screen.getByRole("button", { name: "Restore reviewed application data" });
  expect(restore).toHaveProperty("disabled", true);
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/restore"))).toBe(false);
  fireEvent.click(screen.getByLabelText(/I approve replacing/));
  fireEvent.click(restore);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith("/restore"))).toBe(true));
  const request = fetch.mock.calls.find(([url]) => url.endsWith("/restore"))!;
  expect(JSON.parse(request[1]!.body as string)).toMatchObject({ artifactId: artifact, previewRunId: preview });
});
it("states the small-data and clean-stop contract without promising a native database dump", async () => {
  show();
  await screen.findByText("Shared app");
  expect(screen.getByText(/Initial limit: 32 MiB/)).toBeTruthy();
  expect(screen.getByText(/not a database-native dump/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Run isolated restore drill" })).toBeTruthy();
});
it("says why the dashboard ended a run, in the run list and in a writer review", async () => {
  show({ status: "failed", result: null, failure: APPLICATION_BACKUP_FAILURE.expired }, [
    {
      id: dropped,
      planId: plan,
      hostId: host,
      operation: "capture",
      status: "failed",
      artifactId: artifact,
      createdAt: Date.now(),
      finishedAt: Date.now(),
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.planChanged,
    },
  ]);
  await screen.findByText(TEXT.applicationBackups.failure[APPLICATION_BACKUP_FAILURE.planChanged]);
  fireEvent.click(screen.getByRole("button", { name: "Review live restore" }));
  await screen.findByText(TEXT.applicationBackups.failure[APPLICATION_BACKUP_FAILURE.expired]);
  expect(screen.queryByText(/Waiting for the runner/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Restore reviewed application data" })).toBeNull();
});

it("keeps a run that waits for a person, with its button, however many runs came after it", async () => {
  const run = (place: number, status: ApplicationBackupRun["status"]): ApplicationBackupRun => ({
    id: `00000000-0000-4000-8000-${String(place).padStart(12, "0")}`,
    planId: plan,
    hostId: host,
    operation: "capture",
    status,
    artifactId: artifact,
    createdAt: Date.now() - place,
    finishedAt: Date.now() - place,
    result: null,
    failure: null,
  });
  const newer = Array.from({ length: APPLICATION_BACKUP_FORM.runsShown + 1 }, (_, place) => run(place, "failed"));
  show(reviewed, [...newer, run(newer.length, "recovery-required")]);
  await screen.findByText("Shared app");
  expect(screen.getAllByRole("button", { name: TEXT.applicationBackups.plans.resume })).toHaveLength(1);
});

it("offers no live restore of a backup with no record of what it was copied from, and says why", async () => {
  show(reviewed, [], { restorable: false });
  await screen.findByText(new RegExp(TEXT.applicationBackups.plans.byHandOnly));
  const review = screen.getByRole<HTMLButtonElement>("button", { name: TEXT.applicationBackups.plans.reviewRestore });
  expect(review.disabled).toBe(true);
});

describe("a backup retained for recovery", () => {
  const RELEASE = apiPath(API_ROUTES.applicationBackupRelease, { artifactId: artifact });
  // What the question says a yes means: the part after its question mark.
  const afterQuestion = (sentence: string) => sentence.slice(sentence.indexOf("?") + 2);
  const released = (fetch: ReturnType<typeof show>) => fetch.mock.calls.filter(([url]) => url === RELEASE).length;

  it("is let go only on a yes that says what that means for a copy holding data", async () => {
    const fetch = show(reviewed, [], { retained: true, releasable: true });
    fireEvent.click(await screen.findByRole("button", { name: TEXT.applicationBackups.plans.release }));

    expect(openBand().textContent).toContain(afterQuestion(TEXT.applicationBackups.plans.releaseAsk(true)));
    expect(released(fetch)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: TEXT.applicationBackups.plans.releaseConfirm }));
    await waitFor(() => expect(released(fetch)).toBe(1));
  });

  it("says nothing is lost for one that never received its data", async () => {
    show(reviewed, [], { retained: true, releasable: true, payloadBytes: null });
    fireEvent.click(await screen.findByRole("button", { name: TEXT.applicationBackups.plans.release }));

    expect(openBand().textContent).toContain(afterQuestion(TEXT.applicationBackups.plans.releaseAsk(false)));
  });

  // FIX-179: a capture asked for and never taken, pinned when the database was put back, is no finished backup.
  it("offers a release, and nothing else, for one kept for recovery that never became a backup", async () => {
    const fetch = show(reviewed, [], { retained: true, releasable: true, payloadBytes: null, status: "pending" });

    expect(await screen.findByText(new RegExp(TEXT.applicationBackups.plans.notUsable))).toBeTruthy();
    expect(screen.queryByRole("button", { name: TEXT.applicationBackups.plans.drill })).toBeNull();
    expect(screen.queryByRole("button", { name: TEXT.applicationBackups.plans.reviewRestore })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TEXT.applicationBackups.plans.release }));
    fireEvent.click(screen.getByRole("button", { name: TEXT.applicationBackups.plans.releaseConfirm }));
    await waitFor(() => expect(released(fetch)).toBe(1));
  });

  it("does not list one that failed and is not kept for recovery", async () => {
    show(reviewed, [], { status: "failed" });

    await screen.findByRole("button", { name: TEXT.applicationBackups.plans.capture });
    expect(screen.queryByText(new RegExp(TEXT.applicationBackups.plans.notUsable))).toBeNull();
    expect(screen.queryByRole("button", { name: TEXT.applicationBackups.plans.drill })).toBeNull();
  });

  it("offers no release while a run still needs it", async () => {
    show(reviewed, [], { retained: true, releasable: false });

    expect(await screen.findByText(new RegExp(TEXT.applicationBackups.plans.retained))).toBeTruthy();
    expect(screen.queryByRole("button", { name: TEXT.applicationBackups.plans.release })).toBeNull();
  });
});

describe("adding a plan after another", () => {
  const plans = TEXT.applicationBackups.plans;
  const field = <Element extends HTMLElement = HTMLInputElement>(label: string | RegExp) =>
    screen.getByLabelText<Element>(label);
  const confirmation = () => field(/only Docker containers write/);
  const save = () => screen.getByRole<HTMLButtonElement>("button", { name: plans.save });
  // The first plan as a person fills it in: scheduled, with a SQLite file and boot drills, and the yes it needs.
  const fillFirstPlan = async () => {
    await screen.findByRole("option", { name: "Alder" });
    fireEvent.change(field(plans.name), { target: { value: "Wiki" } });
    fireEvent.change(field<HTMLSelectElement>(plans.host), { target: { value: host } });
    fireEvent.change(field(plans.containerName), { target: { value: "wiki" } });
    fireEvent.change(field(plans.repeat), { target: { value: "6" } });
    fireEvent.change(field(plans.sqliteMount), { target: { value: "/data" } });
    fireEvent.change(field(plans.sqliteFile), { target: { value: "wiki.sqlite" } });
    fireEvent.click(field(TEXT.applicationBackups.boot.allow));
    fireEvent.change(field(TEXT.applicationBackups.boot.environment), { target: { value: "MODE=test" } });
    fireEvent.click(confirmation());
  };

  it("starts the next plan with nothing of the one just saved: no yes, no schedule, no boot settings", async () => {
    const fetch = show();
    await fillFirstPlan();
    expect(save().disabled).toBe(false);

    fireEvent.click(save());
    await waitFor(() => expect(field(plans.name).value).toBe(""));

    const saved = fetch.mock.calls.find(
      ([url, options]) => url === API_ROUTES.applicationBackups && options?.method === "POST",
    )!;
    expect(JSON.parse(String(saved[1]!.body))).toMatchObject({
      hostId: host,
      definition: { name: "Wiki", containerName: "wiki", intervalHours: 6, exclusiveDockerWriters: true },
    });
    expect(confirmation().checked).toBe(false);
    expect(save().disabled).toBe(true);
    expect(field<HTMLSelectElement>(plans.host).value).toBe("");
    expect(field(plans.containerName).value).toBe("");
    expect(field(plans.repeat).value).toBe("");
    expect(field(plans.sqliteMount).value).toBe("");
    expect(field(plans.sqliteFile).value).toBe("");
    expect(field(TEXT.applicationBackups.boot.allow).checked).toBe(false);
  });

  it("asks for the yes again when the container or the host it was said of is changed", async () => {
    show();
    await fillFirstPlan();

    fireEvent.change(field(plans.containerName), { target: { value: "other" } });
    expect(confirmation().checked).toBe(false);
    expect(save().disabled).toBe(true);

    fireEvent.click(confirmation());
    fireEvent.change(field<HTMLSelectElement>(plans.host), { target: { value: "" } });
    expect(confirmation().checked).toBe(false);
  });

  it("keeps what was typed when the save is refused, the yes included", async () => {
    const fetch = show();
    await fillFirstPlan();
    const answering = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url: string, options?: RequestInit) =>
      url === API_ROUTES.applicationBackups && options?.method === "POST"
        ? new Response(JSON.stringify({ error: "invalid_request" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          })
        : answering(url, options),
    );

    fireEvent.click(save());

    await waitFor(() => expect(save().disabled).toBe(false));
    expect(field(plans.name).value).toBe("Wiki");
    expect(field(plans.containerName).value).toBe("wiki");
    expect(confirmation().checked).toBe(true);
  });
});

describe("boot drills", () => {
  const RECIPE = { readySeconds: 30, environment: [] };
  const bootText = TEXT.applicationBackups.boot;
  const bootRun = (over: Partial<ApplicationBootEvidence>, ok: boolean): ApplicationBackupRun => ({
    id: "99999999-9999-4999-8999-999999999999",
    planId: plan,
    hostId: host,
    operation: "boot-drill",
    status: ok ? "succeeded" : "failed",
    artifactId: artifact,
    createdAt: Date.now(),
    finishedAt: Date.now(),
    failure: null,
    result: {
      id: "99999999-9999-4999-8999-999999999999",
      attempt: 0,
      artifactId: artifact,
      ok,
      message: ok ? "Started." : "Did not start.",
      writers: [],
      stopped: [],
      boot: { imageId: "sha256:one", readySeconds: 30, readiness: null, problem: null, logs: null, left: [], ...over },
    },
  });

  it("offers none for a plan that did not ask, or a backup that recorded no image", async () => {
    show();
    await screen.findByText("Shared app");
    expect(screen.queryByRole("button", { name: bootText.run })).toBeNull();
    expect(screen.queryByText(bootText.notVerified)).toBeNull();
    cleanup();
    show(reviewed, [], { recipe: RECIPE, imageId: null });
    await screen.findByText(bootText.notVerified);
    expect(screen.queryByRole("button", { name: bootText.run })).toBeNull();
  });

  it("asks first, then starts it, keeping the two kinds of verified apart", async () => {
    const fetch = show(reviewed, [], { recipe: RECIPE, imageId: "sha256:one" });
    expect(await screen.findByText(bootText.notVerified)).toBeTruthy();
    expect(screen.getByText(new RegExp(bootText.integrityVerified))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: bootText.run }));
    expect(screen.getByText(bootText.confirm)).toBeTruthy();
    expect(fetch.mock.calls.some(([, options]) => String(options?.body).includes("boot-drill"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: bootText.confirmRun }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([, options]) => String(options?.body).includes('"operation":"boot-drill"'))).toBe(
        true,
      ),
    );
  });

  it("cancelling starts nothing", async () => {
    const fetch = show(reviewed, [], { recipe: RECIPE, imageId: "sha256:one" });
    fireEvent.click(await screen.findByRole("button", { name: bootText.run }));
    fireEvent.click(screen.getByRole("button", { name: bootText.cancel }));
    expect(screen.queryByText(bootText.confirm)).toBeNull();
    expect(fetch.mock.calls.some(([, options]) => String(options?.body).includes("boot-drill"))).toBe(false);
  });

  it("shows how it knows, and says so when only staying up is known", async () => {
    show(reviewed, [bootRun({ readiness: "stayed-running" }, true)], {
      recipe: RECIPE,
      imageId: "sha256:one",
    });
    expect(await screen.findByText(bootText.readiness["stayed-running"](30))).toBeTruthy();
    expect(screen.getByText(bootText.notVerified)).toBeTruthy();
  });

  it("shows the last lines of a failure, and whatever could not be removed", async () => {
    show(reviewed, [bootRun({ logs: "the database is corrupt", left: ["autoheal-helper-boot-drill-x"] }, false)], {
      recipe: RECIPE,
      imageId: "sha256:one",
    });
    expect(await screen.findByText("the database is corrupt")).toBeTruthy();
    expect(screen.getByText(bootText.left("autoheal-helper-boot-drill-x"))).toBeTruthy();
  });
});
