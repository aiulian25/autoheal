import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runnerTokenOf, startTestControlPlane, type TestControlPlane } from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ROUTES, type EnrolledHostView } from "../../shared/api.js";
import { HTTP_STATUS, RUNNER_RATE_LIMIT_PER_MINUTE } from "../../shared/constants.js";
import { newEnrolment, newToken } from "../../shared/join-code.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";

describe("the runner API's rate limit", () => {
  let controlPlane: TestControlPlane;
  let tokens: string[];

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    const admin = (await fullySignedInAdmin(controlPlane)).client;
    tokens = [];
    for (const label of ["rowan", "cedar2"]) {
      tokens.push(runnerTokenOf((await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>()));
    }
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  // Every request from loopback, as the runners inside the control plane make them. With a token, or with none.
  const ask = async (token: string | null) =>
    (
      await controlPlane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      })
    ).statusCode;
  const askMany = async (token: string | null, count: number) => {
    const statuses = [];
    for (let request = 0; request < count; request += 1) statuses.push(await ask(token));
    return statuses;
  };
  // A runner trading a join code, from that same address: no token yet, and a code that opens nothing.
  const join = async () =>
    (
      await controlPlane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.join,
        payload: { enrolment: newEnrolment(), token: newToken() },
      })
    ).statusCode;
  // Every row the database has had written since it was opened.
  const written = () => {
    const { sqlite } = controlPlane.services.databaseHandle;
    return (sqlite.prepare("select total_changes() as changes").get() as { changes: number }).changes;
  };

  it("gives each runner its own allowance, though they share an address", async () => {
    const [rowan, cedar2] = tokens as [string, string];
    expect(await askMany(rowan, RUNNER_RATE_LIMIT_PER_MINUTE)).not.toContain(HTTP_STATUS.tooManyRequests);
    expect(await ask(cedar2)).toBe(HTTP_STATUS.ok);
    expect(await ask(rowan)).toBe(HTTP_STATUS.tooManyRequests);
  });

  it("refuses a token that opens nothing without counting it, so a flood of them takes no runner's allowance", async () => {
    const [rowan] = tokens as [string, string];
    const refused = await askMany("a-token-that-opens-nothing", RUNNER_RATE_LIMIT_PER_MINUTE + 1);
    expect(new Set(refused)).toEqual(new Set([HTTP_STATUS.unauthorized]));
    expect(await askMany(rowan, RUNNER_RATE_LIMIT_PER_MINUTE)).not.toContain(HTTP_STATUS.tooManyRequests);
  });

  it("refuses a request with no token the same way, as often as it comes, and keeps nothing of either", async () => {
    const before = written();
    const flood = RUNNER_RATE_LIMIT_PER_MINUTE + 1;
    const refused = [...(await askMany(null, flood)), ...(await askMany("a-token-that-opens-nothing", flood))];
    expect(new Set(refused)).toEqual(new Set([HTTP_STATUS.unauthorized]));
    // Not counted, they are not held back: nothing written for one is what keeps a flood of them from adding up.
    expect(written()).toBe(before);
  });

  it("counts a join by its address, and a flood of refused requests from that address takes none of it", async () => {
    await askMany("a-token-that-opens-nothing", RUNNER_RATE_LIMIT_PER_MINUTE + 1);
    const joins = [];
    for (let request = 0; request < RUNNER_RATE_LIMIT_PER_MINUTE; request += 1) joins.push(await join());
    // Each answered for what it is, a code that opens nothing: the whole allowance was still there.
    expect(new Set(joins)).toEqual(new Set([HTTP_STATUS.unauthorized]));
    expect(await join()).toBe(HTTP_STATUS.tooManyRequests);
  });
});
