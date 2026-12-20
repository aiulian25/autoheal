import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IN_MEMORY_DATABASE,
  LOGIN_ATTEMPT_RETENTION_MILLISECONDS,
  LOGIN_FAILURE_WINDOW_MILLISECONDS,
  LOGIN_FREE_FAILURES,
  LOGIN_FREE_FAILURES_PER_ACCOUNT,
  LOGIN_PLACE_DAYS,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_SECOND,
  SIGN_IN_STEP,
  type SignInStep,
} from "../../shared/constants.js";
import { DatabaseHandle } from "../database/connection.js";
import { loginAttempts } from "../database/schema.js";
import { LoginThrottle, type SignInTry } from "./login-throttle.js";

const OWNER = "alex";
const HOME = "192.0.2.10";
const START = Date.UTC(2026, 11, 12, 9);
const FREE_PASSWORDS = LOGIN_FREE_FAILURES_PER_ACCOUNT[SIGN_IN_STEP.password];
const FREE_CODES = LOGIN_FREE_FAILURES_PER_ACCOUNT[SIGN_IN_STEP.secondStep];
// An address nothing was tried from yet: its own counts are empty, so only the account's can slow it.
const stranger = (index: number) => `198.51.100.${index + 1}`;
const NEW_STRANGER = "203.0.113.200";
// What looking at one password takes on a small machine with many of them waiting.
const LONG_LOOK_MILLISECONDS = 5 * MILLISECONDS_PER_SECOND;

describe("slowing guesses at a sign-in", () => {
  let handle: DatabaseHandle;
  let now: number;
  let throttle: LoginThrottle;

  beforeEach(() => {
    handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    now = START;
    throttle = new LoginThrottle(handle, () => now);
  });

  afterEach(() => {
    handle.close();
  });

  const failFromStrangers = (count: number, step: SignInStep = SIGN_IN_STEP.password, username = OWNER) => {
    for (let index = 0; index < count; index += 1) throttle.record(username, stranger(index), false, step);
  };

  it("slows one address after its free tries, doubling the wait with each one more, and never for good", () => {
    for (let attempt = 0; attempt <= LOGIN_FREE_FAILURES; attempt += 1) throttle.record(OWNER, HOME, false);
    expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(1);

    now += MILLISECONDS_PER_SECOND;
    expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);
    throttle.record(OWNER, HOME, false);
    expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(2);

    now += LOGIN_FAILURE_WINDOW_MILLISECONDS + MILLISECONDS_PER_SECOND;
    expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);
  });

  describe("at one account from many addresses", () => {
    it("lets as many go free as one address would have, then slows every address it has not signed in from", () => {
      failFromStrangers(FREE_PASSWORDS);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(0);

      throttle.record(OWNER, stranger(FREE_PASSWORDS), false);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);
      // One that did try before waits as long: its own single failure asks nothing of it.
      expect(throttle.retryAfterSeconds(OWNER, stranger(0))).toBe(1);

      now += MILLISECONDS_PER_SECOND;
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(0);
      throttle.record(OWNER, NEW_STRANGER, false);
      expect(throttle.retryAfterSeconds(OWNER, stranger(FREE_PASSWORDS + 1))).toBe(2);
    });

    it("never slows the address its owner signed in from, whatever is tried elsewhere", () => {
      throttle.record(OWNER, HOME, true);
      now += MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS * 2);

      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBeGreaterThan(0);
      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);
      expect(throttle.retryAfterSeconds(OWNER, HOME, SIGN_IN_STEP.secondStep)).toBe(0);
    });

    it("knows the owner's place for a month, however little they sign in, and lets it go after that", () => {
      throttle.record(OWNER, HOME, true);
      const signedInAt = now;
      for (const days of [1, 3, 29]) {
        now = signedInAt + days * MILLISECONDS_PER_DAY + MILLISECONDS_PER_SECOND;
        failFromStrangers(FREE_PASSWORDS + 1);
        expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);
        expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);
      }

      now = signedInAt + LOGIN_PLACE_DAYS * MILLISECONDS_PER_DAY + MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS + 1);
      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(1);
    });

    it("takes nobody else's sign-in for the account's, nor a wrong try of its own", () => {
      throttle.record("rowan", HOME, true);
      throttle.record(OWNER, HOME, false);
      now += MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS);

      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(1);
    });

    it("keeps wrong tries for a day and sign-ins for a month", () => {
      const kept = () => handle.database.select({ succeeded: loginAttempts.succeeded }).from(loginAttempts).all();
      throttle.record(OWNER, HOME, true);
      throttle.record(OWNER, HOME, false);
      now += LOGIN_ATTEMPT_RETENTION_MILLISECONDS + MILLISECONDS_PER_SECOND;
      throttle.record(OWNER, NEW_STRANGER, false);
      expect(kept()).toEqual([{ succeeded: true }, { succeeded: false }]);

      now += LOGIN_PLACE_DAYS * MILLISECONDS_PER_DAY;
      throttle.record(OWNER, NEW_STRANGER, false);
      expect(kept()).toEqual([{ succeeded: false }]);
    });

    it("starts the count again when the account signs in", () => {
      failFromStrangers(FREE_PASSWORDS + 1);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);

      now += MILLISECONDS_PER_SECOND;
      throttle.record(OWNER, HOME, true, SIGN_IN_STEP.secondStep);

      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(0);
    });

    it("counts one name however its letters are cased, and another name apart", () => {
      failFromStrangers(FREE_PASSWORDS, SIGN_IN_STEP.password, "ALEX");
      throttle.record("Alex", stranger(FREE_PASSWORDS), false);

      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);
      expect(throttle.retryAfterSeconds("rowan", NEW_STRANGER)).toBe(0);
    });

    it("lets far fewer wrong codes go free, and counts them apart from wrong passwords", () => {
      failFromStrangers(FREE_CODES, SIGN_IN_STEP.secondStep);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER, SIGN_IN_STEP.secondStep)).toBe(0);

      throttle.record(OWNER, stranger(FREE_CODES), false, SIGN_IN_STEP.secondStep);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER, SIGN_IN_STEP.secondStep)).toBe(1);
      // The password is still taken from a new address: whoever guesses codes holds it, and it is the owner's too.
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER, SIGN_IN_STEP.password)).toBe(0);
    });

    it("asks no wait at the second step for wrong passwords, which anyone can make", () => {
      failFromStrangers(FREE_PASSWORDS * 2);

      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER, SIGN_IN_STEP.password)).toBeGreaterThan(0);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER, SIGN_IN_STEP.secondStep)).toBe(0);
    });
  });

  // Each begins before any other has ended, as passwords sent together do: every one takes a while to look at.
  describe("sent at the same moment", () => {
    const AT_ONCE = 40;
    const beginAtOnce = (address: (index: number) => string) =>
      Array.from({ length: AT_ONCE }, (_, index) => throttle.begin(OWNER, address(index)));
    const begunAmong = (tries: readonly SignInTry[]) => tries.filter(({ kind }) => kind === "begun").length;
    const begin = (address: string) => {
      const attempt = throttle.begin(OWNER, address);
      if (attempt.kind !== "begun") throw new Error(`told to wait ${attempt.retryAfterSeconds} s`);
      return attempt;
    };

    it("go as far as they would one after another, from many addresses, one network or one address", () => {
      expect(begunAmong(beginAtOnce(stranger))).toBe(FREE_PASSWORDS + 1);
      now += LOGIN_FAILURE_WINDOW_MILLISECONDS + MILLISECONDS_PER_SECOND;
      expect(begunAmong(beginAtOnce((index) => `2001:db8:1:2::${index + 1}`))).toBe(LOGIN_FREE_FAILURES + 1);
      now += LOGIN_FAILURE_WINDOW_MILLISECONDS + MILLISECONDS_PER_SECOND;
      expect(begunAmong(beginAtOnce(() => NEW_STRANGER))).toBe(LOGIN_FREE_FAILURES + 1);
    });

    it("are told how long to wait, and count for nothing when they are", () => {
      const refused = beginAtOnce(stranger).at(-1);
      expect(refused).toEqual({ kind: "throttled", retryAfterSeconds: 1 });
      expect(throttle.guesses(OWNER)).toMatchObject([{ failures: FREE_PASSWORDS + 1 }]);
    });

    it("ask their wait from when they were found wrong, not from when they began", () => {
      failFromStrangers(FREE_PASSWORDS);
      const attempt = begin(NEW_STRANGER);
      now += LONG_LOOK_MILLISECONDS;
      attempt.end(false);

      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);
    });

    it("start the counts again when one was right, and its address is the account's own from then on", () => {
      failFromStrangers(FREE_PASSWORDS);
      const attempt = begin(HOME);
      now += LONG_LOOK_MILLISECONDS;
      attempt.end(true);
      expect(throttle.guesses(OWNER)).toEqual([]);

      now += MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS + 1);
      expect(throttle.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);
      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);
    });

    it("leave nothing behind when one was right and a code is still to come: no wrong try, and no sign-in", () => {
      failFromStrangers(FREE_PASSWORDS);
      for (let attempt = 0; attempt < AT_ONCE; attempt += 1) begin(HOME).withdraw();
      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(0);

      throttle.record(OWNER, NEW_STRANGER, false);
      expect(throttle.retryAfterSeconds(OWNER, HOME)).toBe(1);
    });

    it("stay wrong ones when nobody says how they ended, as when Autoheal stops meanwhile, and only for the window", () => {
      beginAtOnce(stranger);
      const afterRestart = new LoginThrottle(handle, () => now);
      expect(afterRestart.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(1);

      now += LOGIN_FAILURE_WINDOW_MILLISECONDS + MILLISECONDS_PER_SECOND;
      expect(afterRestart.retryAfterSeconds(OWNER, NEW_STRANGER)).toBe(0);
    });
  });

  describe("from the addresses of one IPv6 network", () => {
    const onNetwork = (host: number) => `2001:db8:1:2::${host.toString(16)}`;

    it("counts them as one address, and the network beside it as another", () => {
      for (let host = 1; host <= LOGIN_FREE_FAILURES + 1; host += 1) throttle.record(OWNER, onNetwork(host), false);

      expect(throttle.retryAfterSeconds(OWNER, onNetwork(0xffff))).toBe(1);
      expect(throttle.retryAfterSeconds(OWNER, "2001:db8:1:3::1")).toBe(0);
    });

    it("knows the owner on every address of the network they signed in from", () => {
      throttle.record(OWNER, onNetwork(1), true);
      now += MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS + 1);

      expect(throttle.retryAfterSeconds(OWNER, onNetwork(2))).toBe(0);
    });

    it("knows it too from a sign-in kept with its whole address, as versions before this one wrote it", () => {
      const before = { username: OWNER, succeeded: true, createdAt: now };
      handle.database
        .insert(loginAttempts)
        .values({ ...before, ip: "2001:db8:1:2:aaaa:bbbb:cccc:dddd" })
        .run();
      now += MILLISECONDS_PER_SECOND;
      failFromStrangers(FREE_PASSWORDS + 1);

      expect(throttle.retryAfterSeconds(OWNER, onNetwork(2))).toBe(0);
      expect(throttle.retryAfterSeconds(OWNER, "2001:db8:1:3::1")).toBe(1);
    });
  });

  describe("what an account's owner is told of", () => {
    it("is nothing while no more wrong tries were made than go free", () => {
      failFromStrangers(FREE_PASSWORDS);
      failFromStrangers(FREE_CODES, SIGN_IN_STEP.secondStep);

      expect(throttle.guesses(OWNER)).toEqual([]);
    });

    it("is each step with more of them, how many there were and from how many addresses", () => {
      failFromStrangers(FREE_PASSWORDS + 2);
      failFromStrangers(FREE_CODES + 1, SIGN_IN_STEP.secondStep);
      throttle.record(OWNER, stranger(0), false, SIGN_IN_STEP.secondStep);

      expect(throttle.guesses(OWNER)).toEqual([
        { step: SIGN_IN_STEP.password, failures: FREE_PASSWORDS + 2, addresses: FREE_PASSWORDS + 2 },
        { step: SIGN_IN_STEP.secondStep, failures: FREE_CODES + 2, addresses: FREE_CODES + 1 },
      ]);
      expect(throttle.guesses("rowan")).toEqual([]);
    });

    it("is nothing again once they are older than the time they are counted for", () => {
      failFromStrangers(FREE_PASSWORDS + 2);
      now += LOGIN_FAILURE_WINDOW_MILLISECONDS + MILLISECONDS_PER_SECOND;

      expect(throttle.guesses(OWNER)).toEqual([]);
    });
  });
});
