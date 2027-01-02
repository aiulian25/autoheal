import { defineConfig } from "@playwright/test";
import { REFUSAL_PATIENCE_MILLISECONDS } from "./test/e2e/refused.js";

export const E2E_PORT = 18443;

export default defineConfig({
  testDir: "test/e2e",
  globalSetup: "./test/e2e/global-setup.ts",
  workers: 1,
  timeout: 180_000,
  // A step may follow a request the dashboard held off for coming too fast: it waits that long, and no less.
  expect: { timeout: REFUSAL_PATIENCE_MILLISECONDS },
  reporter: [["list"]],
  use: {
    baseURL: `https://localhost:${E2E_PORT}`,
    // The browser does not know the test CA; server-side certificate checks are tested elsewhere.
    ignoreHTTPSErrors: true,
    actionTimeout: REFUSAL_PATIENCE_MILLISECONDS,
    navigationTimeout: 30_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
