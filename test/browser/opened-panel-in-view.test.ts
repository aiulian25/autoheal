import { resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { expect, it } from "vitest";
import { API_ROUTES, type EnrolledHostView } from "../../src/shared/api.js";
import { HTTP_HEADERS } from "../../src/shared/constants.js";
import { RUNNER_ROUTES } from "../../src/shared/protocol.js";
import { runnerTokenOf, startTestControlPlane } from "../support/control-plane.js";
import { EVERY_RUNNER_CAPABILITY, containerSnapshot, heartbeatWith, hostHealth } from "../support/inventory.js";
import { fullySignedInAdmin } from "../support/second-factor.js";

// A panel opened from a container's row, in a real browser: wherever the long list was scrolled to, the panel comes
// up to just under its row, which is pinned under the list's header. On a wide screen the page scrolls; narrower than
// the table, the list's own card does.
//   npm run build && DASHBOARD_BROWSER_CHECK=1 npm test -- test/browser/opened-panel-in-view.test.ts
const ORIGIN = "https://autoheal.example.org";
const BUILD = resolve(process.env.DASHBOARD_BUILD ?? "dist/web");
const CONTAINERS = 60;
const FIRST = "app01";
const MIDDLE = "app30";
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 1000, height: 800 };
// A pixel either way for rounding, and a row's own border.
const CLOSE_ENOUGH = 2;

it.runIf(process.env.DASHBOARD_BROWSER_CHECK === "1")(
  "brings a panel opened from the first or a middle row up under its pinned row, wide and narrow",
  async () => {
    const plane = await startTestControlPlane({ webAssetsDirectory: BUILD });
    const { client: admin } = await fullySignedInAdmin(plane);
    const added = (await admin.post(API_ROUTES.hosts, { label: "atlas" })).json<EnrolledHostView>();
    const names = Array.from({ length: CONTAINERS }, (_, index) => `app${String(index + 1).padStart(2, "0")}`);
    const beat = await plane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      headers: {
        authorization: `Bearer ${runnerTokenOf(added)}`,
        [HTTP_HEADERS.runnerCapabilities]: EVERY_RUNNER_CAPABILITY,
      },
      payload: heartbeatWith({
        dryRun: false,
        containerAccess: true,
        containers: names.map((name) => containerSnapshot({ name, composeProject: null })),
        host: hostHealth({ hostname: "atlas" }),
      }),
    });
    expect(beat.statusCode, beat.body).toBe(200);

    const browser = await chromium.launch();
    const open = async (viewport: { width: number; height: number }): Promise<Page> => {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
      await context.route(`${ORIGIN}/**`, async (route) => {
        const request = route.request();
        const path = request.url().slice(ORIGIN.length);
        if (path.startsWith(API_ROUTES.live)) return route.abort();
        const answer = await admin.request({
          method: request.method() as "GET",
          url: path,
          ...(request.postData() === null ? {} : { payload: request.postData()! }),
          headers: {
            "content-type": request.headers()["content-type"] ?? "application/json",
            accept: request.headers()["accept"] ?? "*/*",
          },
        });
        const { "set-cookie": _cookie, ...headers } = answer.headers;
        return route.fulfill({
          status: answer.statusCode,
          headers: headers as Record<string, string>,
          body: answer.rawPayload,
        });
      });
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/hosts/${added.host.id}`);
      await page.getByRole("button", { name: names.at(-1)!, exact: true }).waitFor();
      return page;
    };
    // Where the pinned row, its panel and the list's header are on the screen once the panel is open.
    const measure = (page: Page) =>
      page.evaluate(() => {
        // The row's cells are what is pinned: the row itself keeps its place in the table.
        const row = document.querySelector<HTMLElement>(".host-containers tr.pinned > td")!;
        const panel = document.querySelector<HTMLElement>(".host-containers tr.reach-row")!;
        const header = document.querySelector<HTMLElement>(".host-containers thead th")!;
        return {
          rowTop: row.getBoundingClientRect().top,
          rowBottom: row.getBoundingClientRect().bottom,
          panelTop: panel.getBoundingClientRect().top,
          headerBottom: header.getBoundingClientRect().bottom,
          screen: window.innerHeight,
        };
      });
    // The list left scrolled to its end, then that container's panel opened from its row.
    const openedFromTheEnd = async (page: Page, name: string) => {
      await page.getByRole("button", { name: names.at(-1)!, exact: true }).scrollIntoViewIfNeeded();
      const row = page.getByRole("row").filter({ has: page.getByRole("button", { name, exact: true }) });
      await page.getByRole("button", { name, exact: true }).click({ force: true });
      await row.locator("xpath=following-sibling::tr").getByRole("button", { name: "Edit settings" }).first().click();
      await page.locator(".host-containers tr.reach-row").waitFor();
      return measure(page);
    };

    for (const viewport of [WIDE, NARROW]) {
      for (const name of [FIRST, MIDDLE]) {
        const page = await open(viewport);
        const at = await openedFromTheEnd(page, name);
        const where = `${name} at ${viewport.width} wide: ${JSON.stringify(at)}`;
        // The pinned row rests under the list's header, on the screen, and its panel starts right under it.
        expect(Math.abs(at.rowTop - at.headerBottom), where).toBeLessThanOrEqual(CLOSE_ENOUGH);
        expect(Math.abs(at.panelTop - at.rowBottom), where).toBeLessThanOrEqual(CLOSE_ENOUGH);
        expect(at.panelTop, where).toBeLessThan(at.screen);
        expect(at.rowTop, where).toBeGreaterThanOrEqual(0);
        await page.context().close();
      }
    }
    await browser.close();
  },
  180_000,
);
