import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Before each test file: names tests make up are answered on this machine, never asked of the network's DNS.
const MADE_UP_NAMES = "test/support/made-up-names.ts";
// Before each test file: a wait for something yet to happen goes on for longer than the second it gets by itself.
const PATIENT_WAITS = "test/support/patient-waits.ts";
// Before any server test: the programs those tests run for real are on this machine, or the run says which is not.
const REQUIRED_TOOLS = "test/support/required-tools.ts";
// The longest one test may take: it ends a test that hangs, and measures none. Sign-ins hash with Argon2id, backups
// are encrypted and pages are drawn in jsdom, so a test that takes a second and a half on its own took twenty on a
// machine busy with other work as well as every other file.
const TEST_TIMEOUT_MILLISECONDS = 60_000;
// The longest a step a file runs before or after a test may take, which ends one that hangs: as long as a test, whose
// work it does. The ten seconds it gets by itself were over, on a machine running the whole suite twice at once,
// before a control plane had started, its admin had signed in and an SSH host's runner had reported: a second and a
// half on its own.
const HOOK_TIMEOUT_MILLISECONDS = TEST_TIMEOUT_MILLISECONDS;

export default defineConfig({
  test: {
    globalSetup: ["test/support/temporary-root.ts"],
    projects: [
      {
        test: {
          name: "server",
          environment: "node",
          include: ["src/**/*.test.ts", "test/**/*.test.ts"],
          globalSetup: [REQUIRED_TOOLS],
          setupFiles: [MADE_UP_NAMES, PATIENT_WAITS],
          testTimeout: TEST_TIMEOUT_MILLISECONDS,
          hookTimeout: HOOK_TIMEOUT_MILLISECONDS,
        },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          environment: "jsdom",
          include: ["web/**/*.test.{ts,tsx}"],
          setupFiles: [MADE_UP_NAMES, PATIENT_WAITS, "web/test-setup.ts"],
          testTimeout: TEST_TIMEOUT_MILLISECONDS,
          hookTimeout: HOOK_TIMEOUT_MILLISECONDS,
        },
      },
    ],
  },
});
