import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/shared/redaction.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const REPEATED_WORD = "password.";
const LONG_TOKEN_CHARACTERS = 8_000;
const MASKING_BUDGET_MILLISECONDS = 1_000;
const MASKING_TIMEOUT_MILLISECONDS = 120_000;
const REDIS_PASSWORD = "hunter2-hunter2";

describe("adversarial audit: masking secrets in text a container wrote", () => {
  // AUD-MASK-01: a container's log can hold 256 KiB in one word; this one is 8 KB, a long request path or user agent.
  it(
    "takes no longer for one long word than for many short ones",
    () => {
      const longToken = REPEATED_WORD.repeat(LONG_TOKEN_CHARACTERS / REPEATED_WORD.length);

      const started = performance.now();
      redactSecrets(longToken);
      const took = performance.now() - started;

      expect(took).toBeLessThan(MASKING_BUDGET_MILLISECONDS);
    },
    MASKING_TIMEOUT_MILLISECONDS,
  );

  // AUD-MASK-02: redis://:password@host is how a Redis password is written, with no user name before the colon.
  it("masks the password of an address that names no user", () => {
    const masked = redactSecrets(`Could not reach redis://:${REDIS_PASSWORD}@cache:6379 (connection refused)`);

    expect(masked).not.toContain(REDIS_PASSWORD);
  });
});
