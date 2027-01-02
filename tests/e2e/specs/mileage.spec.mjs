// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

// Profit & Loss uses the server's clock in the account's time zone; give the
// account the browser's zone so "today" is the same day on both.
async function setUp(chef) {
  const tz = await chef.api('PUT', '/api/settings', { timezone: 'America/Los_Angeles' });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const client = await chef.api('POST', '/api/clients', { name: 'Okafor Household', serving_size: 4 });
  expect(client.status).toBe(201);
  const recipe = await chef.api('POST', '/api/recipes', {
    name: 'Harvest Stew', servings_base: 4, ingredients: [{ name: 'carrots', qty_4_serving: '2 cups' }],
  });
  expect(recipe.status).toBe(201);
  return { client: client.body, recipe: recipe.body };
}

test("a chef sets this year's mileage rate, enters miles on a session, and Profit & Loss counts them", async ({ page, chef }) => {
  const errors = watchErrors(page);
  const { client } = await setUp(chef);
  const today = await localToday(page);
  const year = today.slice(0, 4);

  // The rate is per year, with no default: the chef's own.
  await page.goto('/settings');
  const rate = page.getByLabel(`${year} rate ($ per mile)`, { exact: true });
  await expect(rate).toHaveValue('');
  await expect(page.getByText(/IRS standard mileage rate for that year/)).toBeVisible();
  await expect(page.getByText(/a new year's rate leaves past years as they were/)).toBeVisible();
  await rate.fill('0.655');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates).toEqual({ [year]: 0.655 });

  // Miles on a new session, in the wizard's Costing step.
  await page.goto('/sessions/new');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByLabel(/^Date/).fill(today);
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByRole('checkbox', { name: /Harvest Stew/ }).click();
  await page.getByRole('button', { name: 'Next → (1 dish)' }).click();
  await page.getByLabel('Service Fee').fill('300');
  await page.getByLabel('Estimated Ingredient Cost').fill('40');
  await page.getByLabel('Miles Driven (round trip)').fill('42.5');
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByText('42.5 mi', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Create Session' }).click();
  await page.waitForURL(/\/sessions\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());

  // The session shows its miles only; the rate belongs to the year.
  await expect(page.getByText('42.5 mi', { exact: true })).toBeVisible();
  await expect(page.getByText(/mileage at/)).toHaveCount(0);
  const saved = (await chef.api('GET', `/api/sessions/${id}`)).body;
  expect(saved.miles_driven).toBe(42.5);
  expect(saved).not.toHaveProperty('mileage_rate');

  // Junk in the miles box is refused with a message, not cleared or saved.
  await page.getByRole('button', { name: 'Edit costs' }).click();
  await page.getByLabel(/Miles Driven/).fill('12 miles');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Miles driven must be a number from 0 to 10,000')).toBeVisible();
  await page.getByLabel(/Miles Driven/).fill('40');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Costs updated')).toBeVisible();
  await expect(page.getByText('40 mi', { exact: true })).toBeVisible();

  // Profit & Loss: a Mileage column, and the net before and after it.
  await page.goto('/costs');
  const pnl = page.locator('.card', { hasText: 'Profit & Loss' });
  await expect(pnl.getByRole('columnheader', { name: 'Mileage', exact: true })).toBeVisible();
  await expect(pnl.getByRole('columnheader', { name: 'Net after mileage' })).toBeVisible();
  await expect(pnl.getByText(`Miles driven: 40 mi, mileage $26.20 at your ${year} rate of $0.655/mi`)).toBeVisible();
  await expect(pnl.getByText('Net before mileage: -$40.00')).toBeVisible();
  // No revenue yet (nothing paid): net after mileage is -$40.00 - $26.20.
  await expect(pnl.getByRole('row', { name: /^Total/ })).toContainText('-$66.20');
  await expectNoSidewaysScroll(page);

  // The CSV appends the mileage columns.
  const csv = await page.request.get(`/api/costs/pnl/export-csv?year=${year}`);
  const lines = (await csv.text()).split('\n');
  expect(lines[0]).toBe('Month,Revenue,Ingredient Costs,Net,Sales Tax Collected,Invoices Paid,Sessions,Miles,Mileage,Net After Mileage,Other Expenses');
  expect(lines[13]).toMatch(/^"Total \d{4}","0","40","-40","0","0","1","40","26.2","-66.2","0"$/);
  expect(errors).toEqual([]);
});

test("miles in a year with no rate count as $0 until the chef sets that year's rate on the report", async ({ page, chef }) => {
  const { client } = await setUp(chef);
  const today = await localToday(page);
  const year = today.slice(0, 4);
  const s = await chef.api('POST', '/api/sessions', { client_id: client.id, session_date: today, miles_driven: 30 });
  expect(s.status, JSON.stringify(s.body)).toBe(201);

  await page.goto(`/sessions/${s.body.id}`);
  await expect(page.getByText('30 mi', { exact: true })).toBeVisible();

  await page.goto('/costs');
  const pnl = page.locator('.card', { hasText: 'Profit & Loss' });
  await expect(pnl.getByText(`30 miles in ${year} have no mileage rate, so they count as $0.`)).toBeVisible();
  await expect(pnl.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings#mileage');
  const inline = pnl.getByLabel(`Your ${year} rate ($ per mile)`);
  await inline.fill('70 cents');
  await pnl.getByRole('button', { name: `Save ${year} rate` }).click();
  await expect(pnl.getByRole('alert')).toHaveText(`The ${year} mileage rate must be a number from 0 to 10`);
  await inline.fill('0.5');
  await pnl.getByRole('button', { name: `Save ${year} rate` }).click();
  await expect(pnl.getByText(`Miles driven: 30 mi, mileage $15.00 at your ${year} rate of $0.50/mi`)).toBeVisible();
  await expect(pnl.getByText(/have no mileage rate/)).toHaveCount(0);
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates).toEqual({ [year]: 0.5 });
  await expectNoSidewaysScroll(page);
});

test('each year keeps its own rate in Settings', async ({ page, chef }) => {
  const { client } = await setUp(chef);
  const today = await localToday(page);
  const year = Number(today.slice(0, 4));
  const lastYear = String(year - 1);
  const s = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: `${lastYear}-06-15`, miles_driven: 10,
  });
  expect(s.status, JSON.stringify(s.body)).toBe(201);

  // This year and last year (it has miles) are listed; another can be added.
  await page.goto('/settings');
  await expect(page.getByLabel(`${year} rate ($ per mile)`, { exact: true })).toBeVisible();
  await page.getByLabel(`${lastYear} rate ($ per mile)`, { exact: true }).fill('0.6');
  await page.getByLabel(`${year} rate ($ per mile)`, { exact: true }).fill('0.7');
  await page.getByLabel('Add a year').fill('1999');
  await page.getByRole('button', { name: 'Add year' }).click();
  await expect(page.getByText('Enter a year from 2000 to 2100')).toBeVisible();
  await page.getByLabel('Add a year').fill('2020');
  await page.getByRole('button', { name: 'Add year' }).click();
  await page.getByLabel('2020 rate ($ per mile)', { exact: true }).fill('0.575');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates)
    .toEqual({ 2020: 0.575, [lastYear]: 0.6, [year]: 0.7 });

  // Last year's miles count at last year's rate.
  const pnl = (await chef.api('GET', `/api/costs/pnl?year=${lastYear}`)).body;
  expect(pnl.year_mileage_rate).toBe(0.6);
  expect(pnl.totals.mileage).toBe(6);

  // Blank clears one year and leaves the others.
  await page.reload();
  await page.getByLabel('2020 rate ($ per mile)', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates).toEqual({ [lastYear]: 0.6, [year]: 0.7 });
  await expectNoSidewaysScroll(page);
});

test("a Settings page left open doesn't clear or overwrite a rate saved meanwhile elsewhere", async ({ page, chef }) => {
  await setUp(chef);
  const today = await localToday(page);
  const year = today.slice(0, 4);

  await page.goto('/settings');
  const rate = page.getByLabel(`${year} rate ($ per mile)`, { exact: true });
  await expect(rate).toHaveValue('');
  // This year's rate is set elsewhere (the P&L card, another tab) while the
  // page still shows it blank; saving the page leaves it alone.
  const elsewhere = await chef.api('PUT', '/api/settings', { mileage_rates: { [year]: 0.5 } });
  expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  await expect(rate).toHaveValue('0.5'); // the page now shows what was saved
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates).toEqual({ [year]: 0.5 });

  // Changed again elsewhere; a save that adds another year keeps it too.
  await chef.api('PUT', '/api/settings', { mileage_rates: { [year]: 0.6 } });
  await page.getByLabel('Add a year').fill('2020');
  await page.getByRole('button', { name: 'Add year' }).click();
  await page.getByLabel('2020 rate ($ per mile)', { exact: true }).fill('0.575');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(rate).toHaveValue('0.6'); // only after this save answers
  expect((await chef.api('GET', '/api/settings')).body.mileage_rates).toEqual({ 2020: 0.575, [year]: 0.6 });
});
