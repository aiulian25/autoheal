import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTestControlPlane, type TestClient, type TestControlPlane } from "../support/control-plane.js";
import { fullySignedInAdmin } from "../support/second-factor.js";
import { API_ROUTES, apiPath, type BackupView, type RestorePreviewView } from "../../src/shared/api.js";
import { DATABASE_FILE_NAME, HTTP_STATUS, ROLLBACK_SUFFIX } from "../../src/shared/constants.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const OPERATOR_RECOVERY_WORDS = "operator recovery";

describe("adversarial audit: a restore that fails before the database is touched", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let databasePath: string;

  beforeEach(async () => {
    databasePath = join(mkdtempSync(join(tmpdir(), "autoheal-audit-restore-")), DATABASE_FILE_NAME);
    controlPlane = await startTestControlPlane({ databasePath });
    admin = (await fullySignedInAdmin(controlPlane)).client;
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  // AUD-RESTORE-01
  it("leaves nothing behind that refuses the next restore", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const prepared = async () =>
      (await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))).json<RestorePreviewView>();
    const confirmed = async () =>
      admin.post(apiPath(API_ROUTES.restoreConfirm, { restoreId: (await prepared()).restoreId }));

    // The copy of the live database kept for going back cannot be made: something else holds its place, as a full
    // disk would refuse it. Nothing has been swapped when that fails.
    const rollbackPath = `${databasePath}${ROLLBACK_SUFFIX}`;
    mkdirSync(rollbackPath);
    expect((await confirmed()).statusCode).toBeGreaterThanOrEqual(HTTP_STATUS.badRequest);
    rmSync(rollbackPath, { recursive: true });

    const again = await confirmed();

    expect(again.body).not.toContain(OPERATOR_RECOVERY_WORDS);
    expect(again.statusCode).toBe(HTTP_STATUS.ok);
  });
});
