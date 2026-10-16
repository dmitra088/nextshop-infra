import { defineConfig, devices } from "@playwright/test";

/**
 * NextShop end-to-end tests. Run them from the workspace root with `npm run e2e` while `npm run dev` is up: they talk to
 * the local gateway on http://localhost:3000 (and, for the routing contract, to each zone's own dev port). Nothing here
 * starts servers.
 *
 * E2E_BASE_URL points the suite somewhere else (for example the CloudFront domain); tests that need a zone's dev port
 * or the local mail outbox skip themselves then.
 *
 * Tests tagged @http use only the `request` fixture (no browser), so they run once, in the desktop project.
 */
const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  // The first request to each route after `npm run dev` compiles it, which can take a while on a hard disk.
  timeout: 60_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "mobile",
      grepInvert: /@http/,
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 375, height: 812 },
        screen: { width: 375, height: 812 },
        deviceScaleFactor: 2,
      },
    },
  ],
});
