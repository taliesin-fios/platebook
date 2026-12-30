// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The free cake price calculator at /cake-price-calculator: no account, the
 * same math as Costs → Price a cake, nothing sent to the server, and what's
 * typed remembered in the browser.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

test('a visitor prices a cake with no account, makes a customer quote, and finds it again after a reload', async ({ page }) => {
  const errors = watchErrors(page);
  // Nothing typed may reach the server: only the app's own signed-out GETs are allowed.
  const writes = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/') && req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`);
  });

  await page.goto('/cake-price-calculator');
  await expect(page).toHaveURL(/\/cake-price-calculator$/); // not sent to sign in
  await expect(page.getByRole('heading', { level: 1, name: 'Free cake price calculator' })).toBeVisible();
  await expect(page).toHaveTitle(/Free cake price calculator/);
  await expectNoSidewaysScroll(page);

  // Same starting rates and chart as the in-app page.
  await expect(page.getByLabel('Hourly rate')).toHaveValue('25');
  await expect(page.getByLabel('Profit margin')).toHaveValue('30');
  await page.getByRole('button', { name: '+ Add a tier' }).click();
  await page.getByLabel('Tier 2 size').selectOption('6');
  await expect(page.getByLabel('Servings', { exact: true })).toHaveAttribute('placeholder', '32 from the chart');

  // Made-up costs, the batter worked out from the package: $6 for 80 oz, 18 oz used = $1.35.
  await page.getByRole('button', { name: 'Work out the cake batter from the package price' }).click();
  await page.getByLabel('Cake batter package price').fill('6');
  await page.getByLabel('Cake batter package size').fill('80');
  await page.getByLabel('Cake batter amount used').fill('18');
  await expect(page.getByLabel('Cake batter cost')).toHaveText('$1.35');
  await page.getByLabel('Frosting and filling cost').fill('11.76');
  await page.getByLabel('Cake board cost').fill('1.15');
  await page.getByLabel('Box cost').fill('2');
  await page.getByLabel('Baking hours').fill('2');
  await page.getByLabel('Decorating hours').fill('3');
  await page.getByLabel('Overhead for each cake').fill('20');

  // Cost $161.26 ÷ 0.7 = $230.38, up to the next $5 (as in the in-app spec).
  await expect(page.getByTestId('cake-price')).toHaveText('$235.00');
  await expect(page.getByText('$7.34 a serving · serves 32')).toBeVisible();

  // Delivery by the mile, both ways: 10 mi × 2 × $0.75 = $15. Setup $25, 10% tax on cake + setup = $26, 50% deposit.
  await page.getByRole('button', { name: 'By the mile' }).click();
  await page.getByLabel('Miles to the venue').fill('10');
  await page.getByLabel('Rate per mile').fill('0.75');
  await expect(page.getByText('Delivery comes to $15.00.')).toBeVisible();
  await page.getByLabel('Setup fee').fill('25');
  await page.getByLabel('Sales tax').fill('10');
  await page.getByLabel('Deposit to book').fill('50');
  await expect(page.getByText('$301.00 with delivery, setup and tax')).toBeVisible();
  await expect(page.getByText('$150.50 deposit to book')).toBeVisible();
  await expectNoSidewaysScroll(page);

  // The customer quote shows what they pay, not the baker's costs or margin.
  await page.getByLabel('Your business name').fill('Example Cakes');
  await page.getByLabel('Customer', { exact: true }).fill('Sam Example');
  const quote = page.getByTestId('quote-preview');
  await expect(quote).toContainText('Cake quote from Example Cakes');
  await expect(quote).toContainText('Custom cake: 2 tiers (6 and 8 in round), serves 32');
  await expect(quote).toContainText('Total$301.00');
  await expect(quote).toContainText('Balance due$150.50');
  await expect(quote).not.toContainText(/margin|profit|overhead/i);

  // Two cakes from one batch: the quote says how many. No yield: no quote until it's fixed.
  await page.getByLabel('Cakes in this order').fill('2');
  await expect(quote).toContainText('2 × Custom cake: 2 tiers (6 and 8 in round), serves 32 each');
  await page.getByLabel('Cakes per batch').fill('0');
  await expect(quote).toContainText('No price yet');
  await expect(page.getByRole('button', { name: 'Copy the quote' })).toBeDisabled();
  await page.getByLabel('Cakes per batch').fill('1');
  await page.getByLabel('Cakes in this order').fill('1');
  await expect(quote).toContainText('Total$301.00');

  // Accessible at phone width.
  await page.waitForTimeout(350);
  const { violations } = await new AxeBuilder({ page }).options({ preload: false, runOnly: { type: 'tag', values: TAGS } }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);

  // Kept in this browser.
  await page.reload();
  await expect(page.getByTestId('cake-price')).toHaveText('$235.00');
  await expect(page.getByLabel('Cake batter amount used')).toHaveValue('18');
  await expect(page.getByLabel('Your business name')).toHaveValue('Example Cakes');

  // Start over clears it.
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByTestId('cake-price')).toHaveText('$0.00');
  await expect(page.getByLabel('Your business name')).toHaveValue('');

  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
});

test('a signed-in chef can open the free calculator too, and the in-app page keeps its own', async ({ page, chef }) => {
  void chef; // signed in and onboarded
  await page.goto('/cake-price-calculator');
  await expect(page).toHaveURL(/\/cake-price-calculator$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Free cake price calculator' })).toBeVisible();
  await expect(page).toHaveTitle(/Free cake price calculator/);
  // A way back into the app, not sign-up links.
  await expect(page.getByRole('link', { name: 'Create an account' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open the calculator in Menustead' }).click();
  await expect(page).toHaveURL(/\/pricing\/cake$/);
  await expect(page.getByRole('heading', { name: 'Cake pricing' })).toBeVisible();
});

test('a shared link gets the calculator\'s own preview tags, and leaving the page puts the app\'s title back', async ({ page, request }) => {
  // Link previews read the server's HTML without running scripts.
  const html = await (await request.get('/cake-price-calculator')).text();
  expect(html).toContain('<title>Free cake price calculator | Menustead</title>');
  expect(html).toMatch(/<meta property="og:title" content="Free cake price calculator \| Menustead"/);
  expect(html).toMatch(/<meta property="og:description" content="Price a custom cake from what it really costs/);
  const home = await (await request.get('/login')).text();
  expect(home).not.toContain('Free cake price calculator');

  // Opened directly, then left for another signed-out page in the app.
  await page.goto('/cake-price-calculator');
  await expect(page).toHaveTitle(/Free cake price calculator/);
  await page.getByRole('link', { name: 'Sign in' }).first().click();
  await page.waitForURL(/\/login/);
  await expect(page).not.toHaveTitle(/Free cake price calculator/);
  await expect(page.locator('meta[name="description"]')).not.toHaveAttribute('content', /Price a custom cake/);
});
