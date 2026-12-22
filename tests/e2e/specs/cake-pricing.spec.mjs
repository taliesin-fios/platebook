// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

test('a cake is priced from costs, time and margin, its rates are saved, and it starts an invoice draft', async ({ page, chef }) => {
  const errors = watchErrors(page);

  // Reached from the cost tracker.
  await page.goto('/costs');
  await page.getByRole('button', { name: 'Price a cake' }).click();
  await expect(page).toHaveURL(/\/pricing\/cake$/);
  await expect(page.getByRole('heading', { name: 'Cake pricing' })).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Starting rates are filled in once settings load ($25/h, 30% margin).
  await expect(page.getByLabel('Hourly rate')).toHaveValue('25');
  await expect(page.getByLabel('Profit margin')).toHaveValue('30');

  // Two round tiers, 6 and 8 in: 12 + 20 party servings from the chart.
  await page.getByRole('button', { name: '+ Add a tier' }).click();
  await page.getByLabel('Tier 2 size').selectOption('6');
  await expect(page.getByLabel('Servings', { exact: true })).toHaveAttribute('placeholder', '32 from the chart');

  // Made-up costs: $13.11 ingredients, $3.15 supplies, 5 hours, $20 overhead.
  await page.getByLabel('Cake batter cost').fill('8.11');
  await page.getByLabel('Frosting and filling cost').fill('5');
  await page.getByLabel('Cake board cost').fill('1.15');
  await page.getByLabel('Box cost').fill('2');
  await page.getByLabel('Baking hours').fill('2');
  await page.getByLabel('Decorating hours').fill('3');
  await page.getByLabel('Overhead for this cake').fill('20');
  await page.getByLabel('Delivery fee').fill('20');

  // Cost $161.26 ÷ 0.7 = $230.38, rounded up to the next $5.
  await expect(page.getByTestId('cake-price')).toHaveText('$235.00');
  await expect(page.getByText('$7.34 a serving · serves 32')).toBeVisible();
  await expect(page.getByText('$255.00 with delivery')).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Rates saved as the account's defaults.
  await page.getByLabel('Hourly rate').fill('28');
  await page.getByRole('button', { name: 'Save my rates as defaults' }).click();
  await expect.poll(async () => (await chef.api('GET', '/api/settings')).body.cake_pricing?.hourly_rate).toBe(28);

  // One tap starts an invoice draft with the cake and delivery lines
  // ($176.26 at the new rate ÷ 0.7 = $251.80, up to $255).
  await page.getByRole('button', { name: 'Start an invoice draft' }).click();
  await page.waitForURL(/\/invoices\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const inv = (await chef.api('GET', `/api/invoices/${id}`)).body;
  expect(inv.status).toBe('draft');
  expect(inv.line_items.map((li) => [li.description, li.amount])).toEqual([
    ['Custom cake: 2 tiers (6 and 8 in round), serves 32', 255],
    ['Delivery', 20],
  ]);
  expect(inv.internal_notes).toContain('Priced with the cake calculator');

  // The saved rate comes back next time.
  await page.goto('/pricing/cake');
  await expect(page.getByLabel('Hourly rate')).toHaveValue('28');
  expect(errors).toEqual([]);
});

test('typed amounts with commas or a dollar sign are read as the baker means them, and unreadable ones are marked', async ({ page, chef }) => {
  void chef; // signed in and onboarded
  const errors = watchErrors(page);
  await page.goto('/pricing/cake');
  await expect(page.getByLabel('Hourly rate')).toHaveValue('25');

  // "1,000" counts as $1,000 and "$40" as $40: cost $1,040 ÷ 0.7 = $1,485.72,
  // up to the next $5. (Read as $1 and $0 before, it would be $5.00.)
  await page.getByLabel('Cake batter cost').fill('1,000');
  await page.getByLabel('Box cost').fill('$40');
  await expect(page.getByTestId('cake-price')).toHaveText('$1490.00');

  // Text it can't read is marked and explained, not quietly read as part of a number.
  const board = page.getByLabel('Cake board cost');
  await board.fill('about 3');
  await expect(board).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('isn\u2019t a number I can read')).toBeVisible();
  await board.fill('3');
  await expect(board).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('isn\u2019t a number I can read')).toHaveCount(0);
  expect(errors).toEqual([]);
});
