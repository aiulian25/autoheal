export const signInStepMigration = {
  version: 81,
  name: "sign_in_step",
  sql: `
-- Which step of a sign-in an attempt was: the password, or the code after it. Wrong codes are counted for the account
-- apart from wrong passwords, since only someone who holds the password can make one. Attempts kept before this
-- column, a day's worth at most, count as the password's.
ALTER TABLE login_attempts ADD COLUMN step TEXT NOT NULL DEFAULT 'password';
-- Where the account signed in is remembered for a month from here on, so that guesses made elsewhere never slow its
-- owner there. Only a day of it was kept until now, but the audit log has each sign-in that was finished: with a code,
-- a recovery code or a passkey. A right password alone is not one. What is older than a month goes with the next try.
INSERT INTO login_attempts (username, ip, succeeded, step, created_at)
SELECT users.username, audit_events.ip, 1, 'second-step', MAX(audit_events.occurred_at)
FROM audit_events
JOIN users ON users.id = audit_events.actor_id
WHERE audit_events.ip IS NOT NULL
  AND (
    audit_events.action IN ('auth.second_factor_verified', 'auth.recovery_code_used')
    OR (
      audit_events.action = 'auth.login_succeeded'
      AND json_extract(
        CASE WHEN json_valid(audit_events.details_json) THEN audit_events.details_json ELSE '{}' END,
        '$.method'
      ) = 'passkey'
    )
  )
GROUP BY users.username, audit_events.ip;
`,
};
