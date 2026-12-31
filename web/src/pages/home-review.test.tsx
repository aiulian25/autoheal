import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES } from "../../../src/shared/api.js";
import { HOME_REFERENCE_CHECK, HOME_SCAN_INCOMPLETE, type HomeReviewView } from "../../../src/shared/home-review.js";
import { TEXT } from "../constants.js";
import { HomeReviewSection } from "./home-review.js";

const text = TEXT.homeReview;
const VIEW: HomeReviewView = {
  mounted: true,
  connected: true,
  scannedAt: 1,
  log: [],
  deadReferences: [],
  referenceCheck: HOME_REFERENCE_CHECK.complete,
  rooms: [],
  leftovers: [],
  comments: [],
  skippedFiles: [],
  scanIncomplete: null,
};

const shown = (view: HomeReviewView) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === API_ROUTES.homeReview
        ? new Response(JSON.stringify(view), { headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ extras: [], defaultName: "ollama", reviewServerId: null }), {
            headers: { "content-type": "application/json" },
          }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HomeReviewSection />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a look at the configuration that stopped short", () => {
  it.each(Object.values(HOME_SCAN_INCOMPLETE))("says it covers only part, when it ran out of %s", async (why) => {
    shown({ ...VIEW, scanIncomplete: why });
    expect(await screen.findByText(text.scanIncomplete[why])).toBeTruthy();
  });

  it("says nothing of the kind when it saw everything", async () => {
    shown(VIEW);
    await screen.findByText(text.checkAgain);
    for (const said of Object.values(text.scanIncomplete)) expect(screen.queryByText(said)).toBeNull();
  });
});

describe("entities the files name that the home lacks", () => {
  const gone = { file: "automations.yaml", line: 4, entity: "light.gone_lamp", nearest: null };
  const allClaims = [text.deadNone, text.deadNoneRead, ...Object.values(text.deadUnchecked)];
  const onlyThisOf = async (said: string) => {
    expect(await screen.findByText(said)).toBeTruthy();
    for (const other of allClaims.filter((claim) => claim !== said)) expect(screen.queryByText(other)).toBeNull();
  };

  it("says every one exists only after a whole look", async () => {
    shown(VIEW);
    await onlyThisOf(text.deadNone);
  });

  it("says only the files read were checked, after a look cut short or files left unread", async () => {
    shown({ ...VIEW, referenceCheck: HOME_REFERENCE_CHECK.partial });
    await onlyThisOf(text.deadNoneRead);
  });

  it.each([HOME_REFERENCE_CHECK.noFiles, HOME_REFERENCE_CHECK.noInventory] as const)(
    "says nothing was checked when there was %s",
    async (check) => {
      shown({ ...VIEW, referenceCheck: check });
      await onlyThisOf(text.deadUnchecked[check]);
    },
  );

  it("shows what a partial look found, and that there may be more", async () => {
    shown({ ...VIEW, referenceCheck: HOME_REFERENCE_CHECK.partial, deadReferences: [gone] });
    expect(await screen.findByText(gone.entity)).toBeTruthy();
    expect(screen.getByText(text.deadPartial)).toBeTruthy();
    for (const claim of allClaims) expect(screen.queryByText(claim)).toBeNull();
  });
});
