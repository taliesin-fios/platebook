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

test('a chef sets a mileage rate, enters miles on a session, and Profit & Loss counts them', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const { client } = await setUp(chef);
  const today = await localToday(page);

  // The rate: no default, the chef's own.
  await page.goto('/settings');
  const rate = page.getByLabel('Mileage rate ($ per mile)');
  await expect(rate).toHaveValue('');
  await expect(page.getByText(/IRS standard mileage rate for the year/)).toBeVisible();
  await rate.fill('0.655');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.mileage_rate).toBe(0.655);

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

  // The session shows its miles and what they count for.
  await expect(page.getByText('$27.84 mileage at $0.655/mi')).toBeVisible();
  const saved = (await chef.api('GET', `/api/sessions/${id}`)).body;
  expect(saved.miles_driven).toBe(42.5);
  expect(saved.mileage_rate).toBe(0.655);

  // Correcting the miles keeps the session's rate.
  await page.getByRole('button', { name: 'Edit costs' }).click();
  await page.getByLabel(/Miles Driven/).fill('40');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Costs updated')).toBeVisible();
  await expect(page.getByText('$26.20 mileage at $0.655/mi')).toBeVisible();

  // Profit & Loss: a Mileage column, and the net before and after it.
  await page.goto('/costs');
  const pnl = page.locator('.card', { hasText: 'Profit & Loss' });
  await expect(pnl.getByRole('columnheader', { name: 'Mileage' })).toBeVisible();
  await expect(pnl.getByText('Miles driven: 40 mi, mileage $26.20 (your rate now: $0.655/mi)')).toBeVisible();
  await expect(pnl.getByText('Net before mileage: -$40.00')).toBeVisible();
  // No revenue yet (nothing paid): net after mileage is -$40.00 - $26.20.
  await expect(pnl.getByRole('row', { name: /^Total/ })).toContainText('-$66.20');
  await expectNoSidewaysScroll(page);

  // The CSV appends the mileage columns.
  const year = today.slice(0, 4);
  const csv = await page.request.get(`/api/costs/pnl/export-csv?year=${year}`);
  const lines = (await csv.text()).split('\n');
  expect(lines[0]).toBe('Month,Revenue,Ingredient Costs,Net,Sales Tax Collected,Invoices Paid,Sessions,Miles,Mileage,Net After Mileage');
  expect(lines[13]).toMatch(/^"Total \d{4}","0","40","-40","0","0","1","40","26.2","-66.2"$/);
  expect(errors).toEqual([]);
});

test('miles with no rate count as $0 until the chef sets one', async ({ page, chef }) => {
  const { client } = await setUp(chef);
  const today = await localToday(page);
  const s = await chef.api('POST', '/api/sessions', { client_id: client.id, session_date: today, miles_driven: 30 });
  expect(s.status, JSON.stringify(s.body)).toBe(201);

  await page.goto(`/sessions/${s.body.id}`);
  await expect(page.getByText('30 mi', { exact: true })).toBeVisible();
  await expect(page.getByText(/No mileage rate yet/)).toBeVisible();

  await page.goto('/costs');
  const pnl = page.locator('.card', { hasText: 'Profit & Loss' });
  await expect(pnl.getByText('30 mi have no mileage rate, so they count as $0.')).toBeVisible();
  await pnl.getByRole('link', { name: 'Set your mileage rate in Settings' }).click();
  await page.waitForURL(/\/settings/);
  await page.getByLabel('Mileage rate ($ per mile)').fill('0.5');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();

  await page.goto('/costs');
  await expect(pnl.getByText('Miles driven: 30 mi, mileage $15.00 (your rate now: $0.50/mi)')).toBeVisible();
  await expect(pnl.getByText(/have no mileage rate/)).toHaveCount(0);
});
