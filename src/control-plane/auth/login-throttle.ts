import { and, eq, gte, lt, max, or, sql, type SQL } from "drizzle-orm";
import {
  LOGIN_ATTEMPT_RETENTION_MILLISECONDS,
  LOGIN_FAILURE_WINDOW_MILLISECONDS,
  LOGIN_FREE_FAILURES,
  LOGIN_DELAY_GROWTH,
  LOGIN_FREE_FAILURES_PER_ACCOUNT,
  LOGIN_FREE_FAILURES_PER_ADDRESS,
  LOGIN_MAXIMUM_DELAY_SECONDS,
  LOGIN_PLACE_DAYS,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_SECOND,
  SIGN_IN_STEP,
  SIGN_IN_STEPS,
  type SignInStep,
} from "../../shared/constants.js";
import type { DatabaseHandle } from "../database/connection.js";
import { loginAttempts } from "../database/schema.js";
import { addressGroup } from "./address-group.js";

const PLACE_RETENTION_MILLISECONDS = LOGIN_PLACE_DAYS * MILLISECONDS_PER_DAY;

interface FailureCount {
  count: number;
  latest: number | null;
  addresses: number;
}

/** Wrong tries at one step of an account's sign-in, from everywhere, where there are more of them than go free. */
export interface SignInGuesses {
  step: SignInStep;
  failures: number;
  addresses: number;
}

/** A look at a password: refused for now, or begun, and then a wrong try until it says how it ended. */
export type SignInTry =
  | { kind: "throttled"; retryAfterSeconds: number }
  | {
      kind: "begun";
      // It was right, or wrong, as of now.
      end: (succeeded: boolean) => void;
      // It was right and a code is still to come: no wrong try, and no sign-in yet.
      withdraw: () => void;
    };

// What is left of a wait that each failure past the free ones doubles, counted from the latest of them.
function waitLeft(excess: number, latest: number, now: number): number {
  if (excess <= 0) return 0;
  const delaySeconds = Math.min(LOGIN_DELAY_GROWTH ** (excess - 1), LOGIN_MAXIMUM_DELAY_SECONDS);
  return latest + delaySeconds * MILLISECONDS_PER_SECOND - now;
}

/**
 * Growing delays after repeated failures: per account-and-address, per address and, for an address that is no place
 * of the account's, per account. Never a hard lockout. Counts only failures since the last success and within the
 * window. An address is counted as `addressGroup` names it.
 */
export class LoginThrottle {
  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Lets a look at a password begin, unless it has to wait. A look takes a tenth of a second or more. Were it counted
   * only once it is over, any number of passwords sent at the same moment would all find nothing against them, so it
   * counts as a wrong one from here on.
   */
  begin(username: string, ip: string): SignInTry {
    const retryAfterSeconds = this.retryAfterSeconds(username, ip);
    if (retryAfterSeconds > 0) return { kind: "throttled", retryAfterSeconds };
    const itself = eq(loginAttempts.id, this.add(username, ip, false, SIGN_IN_STEP.password));
    return {
      kind: "begun",
      end: (succeeded) => {
        const { database } = this.databaseHandle;
        database.update(loginAttempts).set({ succeeded, createdAt: this.clock() }).where(itself).run();
      },
      withdraw: () => {
        this.databaseHandle.database.delete(loginAttempts).where(itself).run();
      },
    };
  }

  /** The wait asked of a try now: for one that is over at once, as a code is. A look at a password begins instead. */
  retryAfterSeconds(username: string, ip: string, step: SignInStep = SIGN_IN_STEP.password): number {
    const now = this.clock();
    const fromAddress = eq(loginAttempts.ip, addressGroup(ip));
    const forPair = this.recentFailures(and(eq(loginAttempts.username, username), fromAddress)!, now);
    const forAddress = this.recentFailures(fromAddress, now);
    const excess = Math.max(forPair.count - LOGIN_FREE_FAILURES, forAddress.count - LOGIN_FREE_FAILURES_PER_ADDRESS);
    const latest = Math.max(forPair.latest ?? 0, forAddress.latest ?? 0);
    const remaining = Math.max(waitLeft(excess, latest, now), this.accountWait(username, ip, step, now));
    return remaining > 0 ? Math.ceil(remaining / MILLISECONDS_PER_SECOND) : 0;
  }

  record(username: string, ip: string, succeeded: boolean, step: SignInStep = SIGN_IN_STEP.password) {
    this.add(username, ip, succeeded, step);
  }

  /** The account's wrong tries from everywhere, for each step that has more of them than go free. */
  guesses(username: string): SignInGuesses[] {
    const now = this.clock();
    return SIGN_IN_STEPS.flatMap((step) => {
      const { count, addresses } = this.accountFailures(username, step, now);
      return count > LOGIN_FREE_FAILURES_PER_ACCOUNT[step] ? [{ step, failures: count, addresses }] : [];
    });
  }

  private add(username: string, ip: string, succeeded: boolean, step: SignInStep): number {
    const now = this.clock();
    const database = this.databaseHandle.database;
    const { id } = database
      .insert(loginAttempts)
      .values({ username, ip: addressGroup(ip), succeeded, step, createdAt: now })
      .returning({ id: loginAttempts.id })
      .get();
    const failed = eq(loginAttempts.succeeded, false);
    const oldFailure = and(failed, lt(loginAttempts.createdAt, now - LOGIN_ATTEMPT_RETENTION_MILLISECONDS));
    const oldPlace = lt(loginAttempts.createdAt, now - PLACE_RETENTION_MILLISECONDS);
    database.delete(loginAttempts).where(or(oldFailure, oldPlace)).run();
    return id;
  }

  /**
   * What the account's failures everywhere ask of this address: nothing where it is one of the account's places. There
   * its owner is never slowed by guesses made elsewhere, so the count is no way to keep them out; every other address
   * shares one allowance, however many of them there are.
   */
  private accountWait(username: string, ip: string, step: SignInStep, now: number): number {
    const failures = this.accountFailures(username, step, now);
    const wait = waitLeft(failures.count - LOGIN_FREE_FAILURES_PER_ACCOUNT[step], failures.latest ?? 0, now);
    return wait > 0 && this.isPlaceOf(username, ip) ? 0 : wait;
  }

  // One step's failures alone: a wrong code takes the password first, so the two are not anyone's to mix. A success
  // at either step starts both counts again.
  private accountFailures(username: string, step: SignInStep, now: number): FailureCount {
    const ofAccount = eq(loginAttempts.username, username);
    return this.recentFailures(and(ofAccount, eq(loginAttempts.step, step))!, now, ofAccount);
  }

  // Whether one of the sign-ins still kept came from here. Compared group by group: those from before addresses were
  // grouped are kept with an IPv6 address whole.
  private isPlaceOf(username: string, ip: string): boolean {
    const places = this.databaseHandle.database
      .selectDistinct({ ip: loginAttempts.ip })
      .from(loginAttempts)
      .where(and(eq(loginAttempts.username, username), eq(loginAttempts.succeeded, true)))
      .all();
    const here = addressGroup(ip);
    return places.some((place) => addressGroup(place.ip) === here);
  }

  private recentFailures(scope: SQL, now: number, startedAgainBy: SQL = scope): FailureCount {
    const database = this.databaseHandle.database;
    const lastSuccess = database
      .select({ at: max(loginAttempts.createdAt) })
      .from(loginAttempts)
      .where(and(startedAgainBy, eq(loginAttempts.succeeded, true)))
      .get()?.at;
    const since = Math.max(now - LOGIN_FAILURE_WINDOW_MILLISECONDS, lastSuccess ?? 0);
    // Inclusive: a failure in the same millisecond as the last success still counts.
    const result = database
      .select({
        count: sql<number>`count(*)`,
        latest: max(loginAttempts.createdAt),
        addresses: sql<number>`count(distinct ${loginAttempts.ip})`,
      })
      .from(loginAttempts)
      .where(and(scope, eq(loginAttempts.succeeded, false), gte(loginAttempts.createdAt, since)))
      .get();
    return { count: result?.count ?? 0, latest: result?.latest ?? null, addresses: result?.addresses ?? 0 };
  }
}
