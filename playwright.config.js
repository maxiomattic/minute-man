// End-to-end tests: the built app at phone size against a local server (e2e/server.sh).
// Run with scripts/e2e.sh (finds the browsers on NixOS). Screenshots to compare live in e2e/*-snapshots/;
// refresh them on purpose with scripts/e2e.sh --update-snapshots.
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.E2E_PORT || 8790);
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 3,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 30000,
  expect: { timeout: 5000, toHaveScreenshot: { maxDiffPixelRatio: 0.02, animations: 'disabled' } },
  // One set of reference screenshots for every machine (not per OS).
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  use: {
    ...devices['Pixel 7'],
    browserName: 'chromium',
    viewport: { width: 390, height: 844 },
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    serviceWorkers: 'allow',
    timezoneId: 'America/Los_Angeles',
    locale: 'en-US',
  },
  webServer: {
    command: 'e2e/server.sh',
    url: `http://127.0.0.1:${port}/version.json`,
    reuseExistingServer: false,
    timeout: 60000,
    env: { E2E_PORT: String(port) },
  },
});
