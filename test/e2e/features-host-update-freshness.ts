import { expect, type Page } from "@playwright/test";
import {
  API_ROUTES,
  CSRF_HEADER,
  apiPath,
  countPackages,
  type HostPackageSummaryView,
  type HostPackagesView,
  type HostUpdateSettingsView,
  type HostView,
  type SessionView,
} from "../../src/shared/api.js";
import { JOB_ACTION, PACKAGE_NOTICES, isChangingPackageAction, type JobAction } from "../../src/shared/constants.js";
import type { DeliveryContext, NotificationInbox } from "../../src/shared/notification-deliveries.js";
import type { FeatureUIContext } from "./feature-context.js";
import { askedAgain } from "./refused.js";

const SLOW = 150_000;
const NOTICE_KIND: DeliveryContext["kind"] = "package_notice";
// What would change the host: an install, a clean-up, a repair, or a reboot.
const changesHost = (action: JobAction) => isChangingPackageAction(action) || action === JOB_ACTION.reboot;

/**
 * A newer version of a package already offered, put in the fixture host's own offline Debian repository without
 * touching what is installed: a new candidate, as a mirror would publish it. A docker exec can run with umask 000,
 * and dpkg-deb refuses a package folder anyone may write to.
 */
const PUBLISH_ROUTINE_1_2 = [
  "set -eu",
  "umask 022",
  "tree=/tmp/fresh/autoheal-routine-1.2",
  'mkdir -p "$tree/DEBIAN" "$tree/usr/share/autoheal-routine"',
  'echo 1.2 > "$tree/usr/share/autoheal-routine/version"',
  "printf 'Package: autoheal-routine\\nVersion: 1.2\\nArchitecture: all\\nMaintainer: Autoheal tests <tests@autoheal.invalid>\\nDescription: Autoheal test package\\n' > \"$tree/DEBIAN/control\"",
  'dpkg-deb --build --root-owner-group "$tree" /srv/repositories/debian/autoheal-routine_1.2_all.deb > /dev/null',
  "cd /srv/repositories/debian",
  "apt-ftparchive packages . > Packages",
  "apt-ftparchive -o APT::FTPArchive::Release::Origin=Debian -o APT::FTPArchive::Release::Label=Debian -o APT::FTPArchive::Release::Suite=stable -o APT::FTPArchive::Release::Codename=trixie release . > Release",
  "rm -rf /tmp/fresh",
].join("\n");

async function json<Value>(page: Page, path: string): Promise<Value> {
  const response = await askedAgain(() => page.request.get(path));
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
  return response.json() as Promise<Value>;
}

async function put(page: Page, path: string, body: unknown) {
  const session = await json<SessionView>(page, API_ROUTES.session);
  const response = await askedAgain(() =>
    page.request.put(path, {
      data: body,
      headers: { [CSRF_HEADER]: session.csrfToken, origin: new URL(page.url()).origin },
    }),
  );
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
}

const packageNotices = async (page: Page, hostId: string) =>
  (await json<NotificationInbox>(page, API_ROUTES.notificationDeliveries)).events.filter(
    (event) => event.kind === NOTICE_KIND && event.hostId === hostId,
  );

/**
 * HPU-007: one host's packages, as every view counts them and as a person is told of them. Its counts agree between
 * its own view and the fleet's summary; a new candidate published in its repository shows after one check, without a
 * reload; the opt-in notice tells of it once and never again for the same version; and nothing an observation finds
 * asks for an install, a clean-up, a repair or a reboot. Leaves the notices as it found them.
 */
export async function verifyHostUpdateFreshness(
  { page, docker, openHost }: FeatureUIContext,
  fixture: { label: string; container: string },
) {
  const host = (await json<HostView[]>(page, API_ROUTES.hosts)).find(({ label }) => label === fixture.label)!;
  expect(host).toBeTruthy();
  const view = () => json<HostPackagesView>(page, apiPath(API_ROUTES.hostPackages, { hostId: host.id }));
  const summary = async () =>
    (await json<HostPackageSummaryView[]>(page, API_ROUTES.hostPackageSummaries)).find(
      ({ hostId }) => hostId === host.id,
    );

  // One count everywhere: the summary lists and pages go by is the host's own view, counted the same way.
  const before = await view();
  expect(before.checkedAt).not.toBeNull();
  expect((await summary())?.counts).toEqual(countPackages(before.packages, before.keptBack));
  expect((await summary())?.revision).toBe(before.revision);
  const startedJobs = new Set(before.recent.map(({ id }) => id));

  // Notices of every new update, chosen in Settings; what waits now is shown as what will not be told.
  const settings = await json<HostUpdateSettingsView>(page, API_ROUTES.hostUpdateSettings);
  await put(page, API_ROUTES.hostUpdateSettings, { ...settings, notices: PACKAGE_NOTICES.all });
  expect(await packageNotices(page, host.id)).toEqual([]);

  // A newer candidate in the host's repository: one check shows it on the open card, with no reload.
  docker("exec", fixture.container, "sh", "-c", PUBLISH_ROUTINE_1_2);
  await openHost(fixture.label);
  const card = page.getByRole("region", { name: "Host packages" });
  await card.getByRole("button", { name: "Check now" }).click();
  const routine = card.locator("li", { has: page.getByRole("button", { name: "autoheal-routine", exact: true }) });
  await routine.getByRole("button", { name: "autoheal-routine", exact: true }).click();
  await expect(routine).toContainText("1.0 → 1.2", { timeout: SLOW });
  await expect(card).toContainText("Checked");

  // Told once, of that host; the same version checked again is not news.
  await expect.poll(async () => (await packageNotices(page, host.id)).length, { timeout: SLOW }).toBe(1);
  const after = await view();
  expect((await summary())?.revision).toBe(after.revision);
  await card.getByRole("button", { name: "Check now" }).click();
  await expect.poll(async () => (await view()).revision ?? 0, { timeout: SLOW }).toBeGreaterThan(after.revision ?? 0);
  expect(await packageNotices(page, host.id)).toHaveLength(1);

  // Nothing found here asked for a change to the host.
  const asked = (await view()).recent.filter(({ id }) => !startedJobs.has(id));
  expect(asked.filter(({ action }) => changesHost(action))).toEqual([]);

  await put(page, API_ROUTES.hostUpdateSettings, { ...settings, notices: settings.notices ?? PACKAGE_NOTICES.tasks });
}
