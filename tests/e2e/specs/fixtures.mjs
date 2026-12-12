// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Shared fixtures. `chef` is a fresh account per test, signed in on `page`
 * (onboarding skipped), with an `api(method, url, body)` helper that calls
 * the server with the same cookie. Each test sends its own X-Forwarded-For,
 * so the per-IP signup limit applies per test, as it would per visitor.
 * Data is synthetic and every address is on example.test.
 */
import { test as base, expect } from '@playwright/test';

let counter = 0;
const uniq = () => `${process.pid}-${Date.now()}-${++counter}`;

export const test = base.extend({
  // A distinct client address per test (see above), on the app's own /api
  // calls only: on other requests (web fonts) it would fail their CORS check.
  clientIp: async ({}, use, info) => {
    const n = info.workerIndex * 100 + (++counter % 100);
    await use(`10.77.${(n >> 8) & 255}.${n & 255}`);
  },
  page: async ({ page, clientIp }, use) => {
    await page.route('**/api/**', (route) => route.continue({
      headers: { ...route.request().headers(), 'x-forwarded-for': clientIp },
    }));
    await use(page);
  },

  chef: async ({ page, clientIp }, use) => {
    const id = uniq();
    const email = `chef-${id}@example.test`;
    const password = 'e2e-password-12345';
    const headers = { 'x-forwarded-for': clientIp };
    const res = await page.request.post('/api/auth/signup', {
      headers,
      data: { email, password, business_name: `E2E Kitchen ${id}` },
    });
    expect(res.status(), await res.text()).toBe(201);
    const account = await res.json();
    const api = async (method, url, data) => {
      const r = await page.request.fetch(url, { method, data, headers });
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = text; }
      return { status: r.status(), body };
    };
    // Skip the onboarding wizard: these suites test the app behind it.
    const done = await api('POST', '/api/onboarding/complete', {});
    expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
    // The first-run tour is remembered per browser; mark it seen.
    await page.addInitScript((key) => window.localStorage.setItem(key, '1'), `platebook.tourSeen.${account.id}`);
    await use({ ...account, email, password, api });
  },
});

/**
 * Collects uncaught page errors and console errors. A 401 from the app's own
 * "who am I" check on a signed-out page is expected and not collected.
 */
export function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/status of 401/.test(text)) return;
    errors.push(`console: ${text}`);
  });
  return errors;
}

/** Today's date in the browser's (the chef's) time zone, as YYYY-MM-DD. */
export async function localToday(page, offsetDays = 0) {
  return page.evaluate((days) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }, offsetDays);
}

/** The page must not scroll sideways at phone width. */
export async function expectNoSidewaysScroll(page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(fits, `${page.url()} scrolls sideways at ${page.viewportSize()?.width}px`).toBe(true);
}

export { expect };
