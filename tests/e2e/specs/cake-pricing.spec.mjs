// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { readFileSync } from 'node:fs';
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
  await page.getByLabel('Overhead for each cake').fill('20');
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
  expect(inv.materials_cost).toBe(16.26); // ingredients and supplies, not time or overhead

  // Once paid, P&L subtracts the materials; the cost can still be corrected.
  const cost = page.getByLabel(/^Materials Cost/);
  await expect(cost).toHaveValue('16.26');
  await page.getByRole('button', { name: '✅ Paid' }).click();
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await expect(page.getByText('You can still edit the internal notes and materials cost.')).toBeVisible();
  await cost.fill('about 20');
  await expect(cost).toHaveAttribute('aria-invalid', 'true');
  await cost.fill('$20.50');
  await page.getByRole('button', { name: '💾 Save' }).click();
  await expect(cost).toHaveValue('20.5');
  await expectNoSidewaysScroll(page);
  await page.goto('/costs');
  await expect(page.getByRole('row', { name: 'Total $275.00 $20.50 $254.50' })).toBeVisible();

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

  // Text it can't read is marked and explained, with no price until it's fixed.
  const board = page.getByLabel('Cake board cost');
  await board.fill('about 3');
  await expect(board).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('isn\u2019t a number I can read')).toBeVisible();
  await expect(page.getByTestId('cake-price')).toHaveText('—');
  await expect(page.getByRole('button', { name: 'Start an invoice draft' })).toBeDisabled();
  await board.fill('3');
  await expect(board).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('isn\u2019t a number I can read')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a batch order is priced per cake, and its quantity, discount and tax reach the invoice', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
  // The same example the unit tests use: 3 cakes from a batch of 6.
  const { cases } = JSON.parse(readFileSync(
    new URL('../../../client/src/utils/cakePricing.fixtures.json', import.meta.url), 'utf8'));
  const { input, expect: want } = cases.find((c) => c.name.startsWith('half a batch'));

  await page.goto('/pricing/cake');
  await expect(page.getByLabel('Hourly rate')).toHaveValue('25');
  await page.getByLabel('Servings', { exact: true }).fill(String(input.servings));
  await page.getByLabel('Cakes in this order').fill(input.quantity);
  await page.getByLabel('Cakes per batch').fill(input.batchYield);
  await expect(page.getByText('This order uses 0.5 batches')).toBeVisible();
  await page.getByLabel('Cake batter cost').fill(input.ingredients[0].amount);
  await page.getByLabel('Box cost').fill(input.supplies[0].amount);
  await page.getByRole('button', { name: '+ Add a decoration' }).click();
  await page.getByLabel('Decoration 1 cost').fill(input.decorations[0].amount);
  await page.getByLabel('Baking hours').fill(input.batchLabor[0].hours);
  await page.getByLabel('Decorating hours').fill(input.orderLabor[0].hours);
  await page.getByLabel('Overhead for each cake').fill(input.overheadPerCake);
  await page.getByLabel('Profit margin').fill(input.marginPct);
  await page.getByLabel('Round the price up').selectOption('0');

  const panel = page.getByRole('complementary', { name: 'Suggested price' });
  await expect(page.getByTestId('cake-price')).toHaveText(dollars(want.cakePriceCents));
  await expect(panel.getByText(`${dollars(want.cakesCents)} for 3 cakes`)).toBeVisible();
  await expect(panel.getByText(`Break-even: ${dollars(want.costPerCakeCents)} a cake`)).toBeVisible();
  await expectNoSidewaysScroll(page);

  // No yield or a blank margin: no price, and it says what to fix.
  await page.getByLabel('Cakes per batch').fill('0');
  await expect(page.getByTestId('cake-price')).toHaveText('—');
  await expect(page.getByText('Enter how many cakes one batch makes')).toBeVisible();
  // The field is visibly red, not only aria-invalid: the same color as the message.
  await page.getByLabel('Cakes per batch').blur();
  const danger = await page.getByText('Enter how many cakes one batch makes').evaluate((el) => getComputedStyle(el).color);
  await expect(page.getByLabel('Cakes per batch')).toHaveCSS('border-top-color', danger);
  await page.getByLabel('Cakes per batch').fill(input.batchYield);
  await page.getByLabel('Profit margin').fill('');
  await expect(page.getByText('Enter a profit margin from 0 to 90%')).toBeVisible();
  await page.getByLabel('Profit margin').fill(input.marginPct);

  // $137.52 - $7.52 + $20 = $150; 8% tax on that is $12.
  await page.getByLabel('Discount').fill('7.52');
  await page.getByLabel('Delivery fee').fill('20');
  await page.getByLabel('Sales tax').fill('8');
  await page.getByLabel('Tax delivery too').check();
  await expect(panel.getByText('$162.00 with discount, delivery and tax')).toBeVisible();
  await expectNoSidewaysScroll(page);

  await page.getByRole('button', { name: 'Start an invoice draft' }).click();
  await page.waitForURL(/\/invoices\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const inv = (await chef.api('GET', `/api/invoices/${id}`)).body;
  expect(inv.line_items.map((li) => [li.description, li.quantity, li.amount])).toEqual([
    ['Custom cake: 8 in round, serves 20 each', 3, 137.52],
    ['Discount', 1, -7.52],
    ['Delivery', 1, 20],
  ]);
  expect([inv.subtotal, inv.tax_rate, inv.tax_amount, inv.total]).toEqual([150, 8, 12, 162]);
  expect(errors).toEqual([]);
});

test('on a wide screen the price stays in view beside the form', async ({ page, chef }) => {
  void chef; // signed in and onboarded
  await page.setViewportSize({ width: 1100, height: 1000 });
  for (const path of ['/pricing/cake', '/cake-price-calculator']) {
    await page.goto(path);
    await expect(page.getByLabel('Hourly rate')).toHaveValue('25');
    await page.getByLabel('Sales tax').scrollIntoViewIfNeeded();
    await expect(page.getByLabel('Sales tax')).toBeInViewport();
    await expect(page.getByTestId('cake-price')).toBeInViewport();
  }
});
