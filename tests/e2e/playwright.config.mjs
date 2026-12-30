// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { defineConfig, devices } from '@playwright/test';

if (!process.env.E2E_BASE_URL) {
  throw new Error('E2E_BASE_URL is not set: run the suites with `npm run test:e2e` (tests/e2e/run.mjs)');
}

export default defineConfig({
  testDir: './specs',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 2 : 4,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL,
    // A chef in the Americas in the evening, when UTC is already tomorrow:
    // the setting that caught the date bugs fixed in #97.
    timezoneId: 'America/Los_Angeles',
    locale: 'en-US',
    // The app's service worker (offline support) would take page requests out
    // of reach of page.route, which the fixtures use to give each test its
    // own client address. Only offline.spec.mjs turns it on.
    serviceWorkers: 'block',
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'phone',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 }, hasTouch: true },
    },
  ],
});
