// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

test('a client books from the chef\'s link; the chef sees it and waives the deposit', async ({ page, chef, browser }) => {
  const visitor = await browser.newContext({
    viewport: { width: 375, height: 812 }, timezoneId: 'America/New_York',
    extraHTTPHeaders: {},
  });
  const bp = await visitor.newPage();
  const errors = watchErrors(bp);
  await bp.route('**/api/**', (r) => r.continue({ headers: { ...r.request().headers(), 'x-forwarded-for': '10.88.0.1' } }));
  await bp.goto(`/book/${chef.slug}`);
  await bp.getByLabel(/Full Name/).fill('Nakamura Family');
  await bp.getByLabel(/^Email/).fill('nakamura@example.test');
  await bp.getByLabel('Adults').fill('2');
  await bp.getByRole('button', { name: 'Peanuts' }).click();
  await expect(bp.getByRole('button', { name: 'Peanuts' })).toHaveAttribute('aria-pressed', 'true');
  const terms = bp.getByRole('checkbox').last();
  if (await terms.count()) await terms.check();
  await expectNoSidewaysScroll(bp);
  await bp.getByRole('button', { name: /Send Booking Request/ }).click();
  await expect(bp.getByText(/has received your request/)).toBeVisible();
  // No mail transport here: the page must not claim a confirmation went out.
  await expect(bp.getByText(/confirmation sent/i)).toHaveCount(0);
  expect(errors).toEqual([]);
  await visitor.close();

  // The chef sees the request, with the allergy, and settles the deposit by hand.
  const list = await chef.api('GET', '/api/intake');
  const rows = Array.isArray(list.body) ? list.body : list.body.intakes ?? list.body.items ?? [];
  const intake = rows.find((r) => r.name === 'Nakamura Family');
  expect(intake, JSON.stringify(list.body).slice(0, 300)).toBeTruthy();
  await page.goto('/intake');
  await page.getByText('Nakamura Family').first().click();
  await expect(page.getByText('Peanuts').first()).toBeVisible();
  await page.getByRole('button', { name: /Waive Deposit/ }).click();
  await expect.poll(async () => (await chef.api('GET', `/api/payments/status/${intake.id}`)).body.payment_status).toBe('waived');
});

test('a booking link without a valid chef or token shows an error, never a form', async ({ page }) => {
  for (const path of ['/intake/1', '/intake/new', '/intake/abc', '/intake/1?token=forged']) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.getByRole('button', { name: /Send Booking Request/ })).toHaveCount(0);
    });
  }
  await page.goto('/book/no-such-chef-anywhere');
  await expect(page.getByRole('button', { name: /Send Booking Request/ })).toHaveCount(0);
});
