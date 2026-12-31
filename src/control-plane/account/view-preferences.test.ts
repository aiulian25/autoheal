import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTestControlPlane, type TestClient, type TestControlPlane } from "../../../test/support/control-plane.js";
import { currentCode, fullySignedInAdmin, NEW_ADMIN_PASSWORD } from "../../../test/support/second-factor.js";
import { API_ROUTES, apiPath } from "../../shared/api.js";
import { TOTP_PERIOD_SECONDS } from "../../shared/constants.js";
import { VIEW_LIMITS, type BoardArrangement, type ViewPreferences } from "../../shared/view-preferences.js";
import { userViewPreferences } from "../database/schema.js";

const VIEW = { name: "Problems on Alder", search: "", problemsOnly: true, hostId: "host-1" };
const ARRANGED: BoardArrangement = { order: ["needsYou", "noticed", "autoheal", "done"], hidden: ["done"] };

describe("a person's own views and board", () => {
  let plane: TestControlPlane;
  let admin: TestClient;
  let secret: string;
  const stored = async (client = admin) =>
    (await client.get(API_ROUTES.accountViewPreferences)).json<ViewPreferences>();
  const save = (body: object = VIEW, client = admin) => client.post(API_ROUTES.accountSavedViews, body);
  const adminRow = () => plane.services.databaseHandle.database.select().from(userViewPreferences).get();
  const writeStored = (text: string) =>
    plane.services.databaseHandle.database.update(userViewPreferences).set({ preferencesJson: text }).run();

  beforeEach(async () => {
    plane = await startTestControlPlane();
    ({ client: admin, secret } = await fullySignedInAdmin(plane));
  });
  afterEach(async () => {
    await plane.app.close();
    await plane.runnerApp.close();
  });

  it("is nothing at all until someone opts in", async () => {
    expect(await stored()).toEqual({ views: [], board: null, hostCards: {}, installDomain: null });
    expect(adminRow()).toBeUndefined();
  });

  it("saves, updates by name, and removes a view", async () => {
    expect((await save()).statusCode).toBe(200);
    const [first] = (await stored()).views;
    expect(first).toMatchObject(VIEW);
    await save({ ...VIEW, search: "db" });
    const updated = (await stored()).views;
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ id: first!.id, search: "db" });

    const gone = await admin.delete(apiPath(API_ROUTES.accountSavedView, { viewId: first!.id }));
    expect(gone.statusCode).toBe(200);
    expect((await stored()).views).toEqual([]);
    expect((await admin.delete(apiPath(API_ROUTES.accountSavedView, { viewId: first!.id }))).statusCode).toBe(404);
  });

  it("survives signing out and back in", async () => {
    await save(VIEW);
    await admin.put(API_ROUTES.accountBoardArrangement, ARRANGED);
    await admin.post(API_ROUTES.logout);
    expect((await admin.get(API_ROUTES.accountViewPreferences)).statusCode).toBe(401);

    plane.clock.now += TOTP_PERIOD_SECONDS * 1000;
    await admin.signIn("admin", NEW_ADMIN_PASSWORD);
    await admin.post(API_ROUTES.secondFactor, { code: currentCode(secret, plane.clock.now) });
    const after = await stored();
    expect(after.views).toHaveLength(1);
    expect(after.board).toEqual(ARRANGED);
  });

  it("refuses anything but the few settings allowed, and keeps to its bounds", async () => {
    expect((await save({ ...VIEW, grants: ["*"] })).statusCode).toBe(400);
    expect((await save({ ...VIEW, password: "secret" })).statusCode).toBe(400);
    expect((await save({ ...VIEW, name: "" })).statusCode).toBe(400);
    expect((await save({ ...VIEW, search: "x".repeat(VIEW_LIMITS.searchCharacters + 1) })).statusCode).toBe(400);
    expect((await admin.put(API_ROUTES.accountBoardArrangement, { ...ARRANGED, panels: [] })).statusCode).toBe(400);
    for (let index = 0; index < VIEW_LIMITS.views; index += 1) await save({ ...VIEW, name: `View ${index}` });
    expect((await save({ ...VIEW, name: "One too many" })).statusCode).toBe(409);
    // Updating one already there still works at the limit.
    expect((await save({ ...VIEW, name: "View 0", search: "db" })).statusCode).toBe(200);
  });

  describe("a host's cards as arranged", () => {
    const cards = (hostId: string, body: object) => admin.put(apiPath(API_ROUTES.accountHostCards, { hostId }), body);
    const ARRANGED_CARDS = { pinned: ["system"], hidden: ["history", "control"] };

    it("are kept with the account for each host apart, survive signing out, and leave no entry once nothing is chosen", async () => {
      expect((await cards("h1", ARRANGED_CARDS)).json<ViewPreferences>().hostCards).toEqual({ h1: ARRANGED_CARDS });
      await cards("h2", { pinned: [], hidden: ["updates"] });
      await admin.post(API_ROUTES.logout);
      // Signed out, nothing of it can be read.
      expect((await admin.get(API_ROUTES.accountViewPreferences)).statusCode).toBe(401);
      expect((await cards("h1", ARRANGED_CARDS)).statusCode).toBe(401);

      plane.clock.now += TOTP_PERIOD_SECONDS * 1000;
      await admin.signIn("admin", NEW_ADMIN_PASSWORD);
      await admin.post(API_ROUTES.secondFactor, { code: currentCode(secret, plane.clock.now) });
      expect((await stored()).hostCards).toEqual({ h1: ARRANGED_CARDS, h2: { pinned: [], hidden: ["updates"] } });

      await cards("h1", { pinned: [], hidden: [] });
      expect((await stored()).hostCards).toEqual({ h2: { pinned: [], hidden: ["updates"] } });
    });

    it("are there in a second browser signed in to the same account, for that host and no other", async () => {
      await cards("h1", ARRANGED_CARDS);

      plane.clock.now += TOTP_PERIOD_SECONDS * 1000;
      const phone = plane.client();
      await phone.signIn("admin", NEW_ADMIN_PASSWORD);
      await phone.post(API_ROUTES.secondFactor, { code: currentCode(secret, plane.clock.now) });

      expect((await stored(phone)).hostCards).toEqual({ h1: ARRANGED_CARDS });
      // What the phone then hides on another host is that host's alone, and the first browser reads it too.
      await phone.put(apiPath(API_ROUTES.accountHostCards, { hostId: "h2" }), { pinned: [], hidden: ["updates"] });
      expect((await stored()).hostCards).toEqual({ h1: ARRANGED_CARDS, h2: { pinned: [], hidden: ["updates"] } });
    });

    it("take card names only, within their bounds, and leave views and the board alone", async () => {
      await save();
      await admin.put(API_ROUTES.accountBoardArrangement, ARRANGED);
      expect((await cards("h1", { ...ARRANGED_CARDS, label: "Alder" })).statusCode).toBe(400);
      expect((await cards("h1", { pinned: [42], hidden: [] })).statusCode).toBe(400);
      expect(
        (await cards("h1", { pinned: ["x".repeat(VIEW_LIMITS.cardIdCharacters + 1)], hidden: [] })).statusCode,
      ).toBe(400);
      const tooMany = Array.from({ length: VIEW_LIMITS.arrangedCards + 1 }, (_unused, index) => `card-${index}`);
      expect((await cards("h1", { pinned: tooMany, hidden: [] })).statusCode).toBe(400);
      expect((await cards("h".repeat(VIEW_LIMITS.hostIdCharacters + 1), ARRANGED_CARDS)).statusCode).toBe(400);
      expect((await stored()).hostCards).toEqual({});

      expect((await cards("h1", ARRANGED_CARDS)).statusCode).toBe(200);
      const after = await stored();
      expect(after.views).toHaveLength(1);
      expect(after.board).toEqual(ARRANGED);
    });

    it("keep no more hosts than the limit: the one arranged longest ago goes", async () => {
      for (let index = 0; index <= VIEW_LIMITS.arrangedHosts; index += 1) {
        await cards(`host-${index}`, { pinned: [], hidden: ["history"] });
      }
      const kept = Object.keys((await stored()).hostCards);
      expect(kept).toHaveLength(VIEW_LIMITS.arrangedHosts);
      expect(kept).not.toContain("host-0");
      expect(kept).toContain(`host-${VIEW_LIMITS.arrangedHosts}`);
    });
  });

  describe("the domain apps are installed under", () => {
    const remember = (body: object) => admin.put(API_ROUTES.accountInstallDomain, body);

    it("is kept with the account, read only when signed in, and forgotten when emptied", async () => {
      expect((await stored()).installDomain).toBeNull();
      expect((await remember({ domain: " apps.example.test " })).json<ViewPreferences>().installDomain).toBe(
        "apps.example.test",
      );
      await admin.post(API_ROUTES.logout);
      expect((await admin.get(API_ROUTES.accountViewPreferences)).statusCode).toBe(401);
      expect((await remember({ domain: "other.example.test" })).statusCode).toBe(401);

      plane.clock.now += TOTP_PERIOD_SECONDS * 1000;
      await admin.signIn("admin", NEW_ADMIN_PASSWORD);
      await admin.post(API_ROUTES.secondFactor, { code: currentCode(secret, plane.clock.now) });
      expect((await stored()).installDomain).toBe("apps.example.test");

      await remember({ domain: "" });
      expect((await stored()).installDomain).toBeNull();
    });

    it("takes a domain's length and nothing beside it, leaving the rest of the preferences alone", async () => {
      await save();
      expect((await remember({ domain: "x".repeat(VIEW_LIMITS.domainCharacters + 1) })).statusCode).toBe(400);
      expect((await remember({ domain: "apps.example.test", host: "h1" })).statusCode).toBe(400);
      expect((await remember({})).statusCode).toBe(400);
      expect((await stored()).installDomain).toBeNull();
      expect((await remember({ domain: "apps.example.test" })).statusCode).toBe(200);
      expect((await stored()).views).toHaveLength(1);
    });
  });

  it("refuses a board that leaves out a column, repeats one, or shows none", async () => {
    const put = (body: object) => admin.put(API_ROUTES.accountBoardArrangement, body);
    expect((await put({ order: ["noticed"], hidden: [] })).statusCode).toBe(400);
    expect((await put({ ...ARRANGED, order: ["noticed", "noticed", "autoheal", "done"] })).statusCode).toBe(400);
    expect((await put({ ...ARRANGED, order: [...ARRANGED.order.slice(0, 3), "secrets"] })).statusCode).toBe(400);
    expect((await put({ order: ARRANGED.order, hidden: ARRANGED.order })).statusCode).toBe(400);
  });

  it("resets the board without losing saved views", async () => {
    await save();
    expect((await admin.put(API_ROUTES.accountBoardArrangement, ARRANGED)).statusCode).toBe(200);
    expect((await stored()).board).toEqual(ARRANGED);
    expect((await admin.delete(API_ROUTES.accountBoardArrangement)).statusCode).toBe(200);
    const after = await stored();
    expect(after.board).toBeNull();
    expect(after.views).toHaveLength(1);
  });

  it("removing a view leaves the board as arranged", async () => {
    await save();
    await admin.put(API_ROUTES.accountBoardArrangement, ARRANGED);
    const [view] = (await stored()).views;
    await admin.delete(apiPath(API_ROUTES.accountSavedView, { viewId: view!.id }));
    expect((await stored()).board).toEqual(ARRANGED);
  });

  describe("what is stored from another version, or damaged", () => {
    beforeEach(async () => {
      await save();
    });

    it("keeps what it supports, and discards the rest", async () => {
      writeStored(
        JSON.stringify({
          version: 1,
          extra: "ignored",
          views: [{ ...VIEW, id: "a" }, { ...VIEW, id: "b", name: "" }, { id: "c", grants: ["*"] }, "nonsense"],
          board: { order: ["done", "retired", "noticed"], hidden: ["retired", "done"], panels: ["x"] },
        }),
      );
      const read = await stored();
      expect(read.views.map(({ id }) => id)).toEqual(["a"]);
      // A column it no longer has is gone; those it has that were not saved go last, as they come.
      expect(read.board).toEqual({ order: ["done", "noticed", "autoheal", "needsYou"], hidden: ["done"] });
    });

    it.each([
      ["not JSON", "{broken"],
      ["a version it does not know", JSON.stringify({ version: 2, views: [{ ...VIEW, id: "a" }] })],
      ["no record at all", "null"],
    ])("treats %s as nothing saved, and can save over it", async (_name, text) => {
      writeStored(text);
      expect(await stored()).toEqual({ views: [], board: null, hostCards: {}, installDomain: null });
      expect((await save()).statusCode).toBe(200);
      expect((await stored()).views).toHaveLength(1);
    });

    it("goes with its owner", async () => {
      const { sqlite, database } = plane.services.databaseHandle;
      const { userId } = database.select().from(userViewPreferences).get()!;
      sqlite.pragma("foreign_keys = OFF");
      const references = sqlite.prepare("PRAGMA foreign_key_list(user_view_preferences)").all();
      sqlite.pragma("foreign_keys = ON");
      expect(references).toMatchObject([{ table: "users", on_delete: "CASCADE" }]);
      expect(
        database.select().from(userViewPreferences).where(eq(userViewPreferences.userId, userId)).get(),
      ).toBeDefined();
    });
  });
});
