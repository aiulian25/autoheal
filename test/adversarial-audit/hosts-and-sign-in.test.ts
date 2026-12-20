import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PUBLIC_HOST,
  PUBLIC_ORIGIN,
  TRUSTED_PROXY,
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../support/control-plane.js";
import { heartbeatWith } from "../support/inventory.js";
import { NEW_ADMIN_PASSWORD, currentCode, fullySignedInAdmin } from "../support/second-factor.js";
import { API_ROUTES, CSRF_HEADER, type EnrolledHostView, type HostView } from "../../src/shared/api.js";
import { HTTP_STATUS } from "../../src/shared/constants.js";
import { RUNNER_ROUTES } from "../../src/shared/protocol.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const DISTINCT_ADDRESSES = 40;
const OWNER_USERNAME = "admin";
const NAMED_HOST_LABEL = "HP";
const REPORTED_HOST_LABEL = "hp";
const FORWARDED_FOR_HEADER = "x-forwarded-for";
// Far enough from the current step that no accepted window holds it.
const WRONG_CODE_STEP_OFFSET = 500;
const addressNumbered = (index: number) => `198.51.100.${index + 1}`;

describe("adversarial audit: hosts and sign-in", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let secret: string;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    ({ client: admin, secret } = await fullySignedInAdmin(controlPlane));
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const sendHeartbeat = (token: string, payload: object) =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });

  const signInFrom = (address: string, password: string) =>
    controlPlane.app.inject({
      method: "POST",
      url: API_ROUTES.login,
      remoteAddress: TRUSTED_PROXY,
      headers: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, [FORWARDED_FOR_HEADER]: address },
      payload: { username: OWNER_USERNAME, password },
    });

  // AUD-HOST-01
  it("takes a heartbeat from a host whose reported name differs from another host's only by case", async () => {
    await admin.post(API_ROUTES.hosts, { label: NAMED_HOST_LABEL });
    const unnamed = (await admin.post(API_ROUTES.hosts, {})).json<EnrolledHostView>();
    const token = runnerTokenOf(unnamed);

    const answers = [
      await sendHeartbeat(token, heartbeatWith({ hostLabel: REPORTED_HOST_LABEL })),
      await sendHeartbeat(token, heartbeatWith({ hostLabel: REPORTED_HOST_LABEL })),
    ];

    expect(answers.map((answer) => answer.statusCode)).toEqual([HTTP_STATUS.ok, HTTP_STATUS.ok]);
    const labels = (await admin.get(API_ROUTES.hosts)).json<HostView[]>().map((host) => host.label);
    expect(new Set(labels.map((label) => label.toLowerCase())).size).toBe(labels.length);
  });

  // AUD-AUTH-01
  it("slows guesses at one account however many addresses they come from", async () => {
    const answers = [];
    for (let index = 0; index < DISTINCT_ADDRESSES; index += 1) {
      answers.push((await signInFrom(addressNumbered(index), `wrong-password-${index}`)).statusCode);
    }
    // Forty wrong passwords for one account inside a minute: some of them must have been told to wait.
    expect(answers).toContain(HTTP_STATUS.tooManyRequests);
  });

  // The right password, then one code: what someone holding the password alone can keep doing.
  const guessCodeFrom = async (address: string, code: string) => {
    const signedIn = await signInFrom(address, NEW_ADMIN_PASSWORD);
    const cookie = signedIn.cookies[0]!;
    const csrfToken = signedIn.json<{ csrfToken: string }>().csrfToken;
    return controlPlane.app.inject({
      method: "POST",
      url: API_ROUTES.secondFactor,
      remoteAddress: TRUSTED_PROXY,
      headers: {
        host: PUBLIC_HOST,
        origin: PUBLIC_ORIGIN,
        [FORWARDED_FOR_HEADER]: address,
        [CSRF_HEADER]: csrfToken,
        cookie: `${cookie.name}=${cookie.value}`,
      },
      payload: { code },
    });
  };

  // AUD-AUTH-02
  it("slows guesses at the second step however many addresses they come from", async () => {
    const wrongCode = currentCode(secret, controlPlane.clock.now, WRONG_CODE_STEP_OFFSET);
    const answers = [];
    for (let index = 0; index < DISTINCT_ADDRESSES; index += 1) {
      answers.push((await guessCodeFrom(addressNumbered(index), wrongCode)).statusCode);
    }
    expect(answers).toContain(HTTP_STATUS.tooManyRequests);
  });
});
