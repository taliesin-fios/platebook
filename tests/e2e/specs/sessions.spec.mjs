// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import fs from 'node:fs';
import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

// 8:30 pm on Dec 11 in Los Angeles is already Dec 12 in UTC: a session on
// the chef's "today" must still count as upcoming, and save like any other.
const EVENING_LA = new Date('2026-12-12T04:30:00Z');
const TODAY_LA = '2026-12-11';

async function seedClientAndRecipes(chef) {
  const client = await chef.api('POST', '/api/clients', {
    name: 'Rivera Household', email: 'rivera@example.test', allergens: ['Peanuts'], serving_size: 4,
  });
  expect(client.status).toBe(201);
  const stew = await chef.api('POST', '/api/recipes', {
    name: 'Harvest Stew', servings_base: 4,
    ingredients: [{ name: 'carrots', qty_4_serving: '2 cups' }],
  });
  const satay = await chef.api('POST', '/api/recipes', {
    name: 'Peanut Satay', servings_base: 4,
    ingredients: [{ name: 'peanut butter', qty_4_serving: '1 cup' }],
  });
  expect(stew.status).toBe(201);
  expect(satay.status).toBe(201);
  return { client: client.body, stew: stew.body, satay: satay.body };
}

test('a chef books a session with the wizard, and edits its costs and notes', async ({ page, chef }) => {
  const errors = watchErrors(page);
  await page.clock.install({ time: EVENING_LA });
  const { client } = await seedClientAndRecipes(chef);

  await page.goto('/sessions/new');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByLabel(/^Date/).fill(TODAY_LA);
  await page.getByLabel('Time').fill('17:00');
  await page.getByRole('button', { name: 'Confirmed' }).click();
  await expect(page.getByRole('button', { name: 'Confirmed' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Next →' }).click();

  // Menu: the satay contains the client's allergen, so it is hidden until
  // the chef chooses to see conflicts; book it anyway with the stew.
  await expect(page.getByText('Hiding 1 allergen conflict', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: /Harvest Stew/ }).click();
  await expect(page.getByRole('button', { name: 'Next → (1 dish)' })).toBeVisible();
  await page.getByRole('switch', { name: 'Hide allergen conflicts' }).click();
  await page.getByRole('checkbox', { name: /Peanut Satay/ }).click();
  await page.getByRole('button', { name: 'Next → (2 dishes)' }).click();
  await page.getByLabel('Service Fee').fill('300');
  await page.getByLabel('Estimated Ingredient Cost').fill('75');
  await page.getByLabel('Chef Notes').fill('Gate code 1234');
  await page.getByRole('button', { name: 'Next →' }).click();

  await expect(page.getByText('Allergen Conflict Detected')).toBeVisible();
  await page.getByRole('checkbox', { name: /acknowledge this allergen conflict/ }).check();
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: 'Create Session' }).click();
  await page.waitForURL(/\/sessions\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());

  const saved = (await chef.api('GET', `/api/sessions/${id}`)).body;
  expect(saved.session_date).toBe(TODAY_LA);
  expect(saved.status).toBe('Confirmed');
  expect(Number(saved.service_fee)).toBe(300);
  expect(Number(saved.ingredient_cost)).toBe(75);
  expect(saved.chef_notes).toBe('Gate code 1234');

  // Edit costs and notes on a session with an acknowledged allergen conflict
  // (this used to fail with "Could not save").
  await page.getByRole('button', { name: 'Edit costs' }).click();
  await page.getByLabel('Service fee').fill('325.50');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('$325.50').first()).toBeVisible();
  await page.getByRole('button', { name: /^Edit$/ }).click();
  await page.getByLabel('Session notes').fill('Gate code 4321, dog is friendly');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Notes saved')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Gate code 4321, dog is friendly')).toBeVisible();
  await expect(page.getByText('$325.50').first()).toBeVisible();

  // Tonight's session is upcoming on the chef's own calendar day.
  await page.goto('/sessions');
  await expect(page.getByText('Upcoming (1)')).toBeVisible();
  await expect(page.getByText('Rivera Household').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('sessions from yesterday are past and tomorrow\'s are upcoming, by the chef\'s date', async ({ page, chef }) => {
  await page.clock.install({ time: EVENING_LA });
  const { client, stew } = await seedClientAndRecipes(chef);
  for (const date of ['2026-12-10', '2026-12-11', '2026-12-12']) {
    const r = await chef.api('POST', '/api/sessions', { client_id: client.id, session_date: date, recipe_ids: [stew.id] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
  await page.goto('/sessions');
  await expect(page.getByText('Upcoming (2)')).toBeVisible();
  await expect(page.getByText('Past (1)')).toBeVisible();
  await expect(page.getByText('1 dish', { exact: true }).first()).toBeVisible();
});

test('another account\'s session is "not found", and its data never shows', async ({ page, chef, browser }) => {
  // A second chef in a separate browser makes a session...
  const other = await browser.newContext();
  const op = await other.newPage();
  // Its own address, distinct per run, so repeats stay under the signup limit.
  const ip = { 'x-forwarded-for': `10.99.${(process.pid >> 8) & 255}.${Date.now() % 250}` };
  const signup = await op.request.post(`${process.env.E2E_BASE_URL}/api/auth/signup`, {
    headers: ip, data: { email: `other-${Date.now()}@example.test`, password: 'e2e-password-12345', business_name: 'Other Kitchen' },
  });
  expect(signup.status()).toBe(201);
  const c = await op.request.post(`${process.env.E2E_BASE_URL}/api/clients`, { headers: ip, data: { name: 'Secret Household' } });
  const s = await op.request.post(`${process.env.E2E_BASE_URL}/api/sessions`, {
    headers: ip, data: { client_id: (await c.json()).id, session_date: '2026-12-20' },
  });
  const sid = (await s.json()).id;
  await other.close();

  // ...which the first chef can't open.
  await page.goto(`/sessions/${sid}`);
  await expect(page.getByText(/not found/i).first()).toBeVisible();
  await expect(page.getByText('Secret Household')).toHaveCount(0);
  expect((await chef.api('GET', `/api/sessions/${sid}`)).status).toBe(404);
});

test('the cook-day sheet downloads as a PDF, and says it needs a connection when offline', async ({ page, context, chef }) => {
  const errors = watchErrors(page);
  const { client, stew } = await seedClientAndRecipes(chef);
  const created = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: '2026-12-20', session_time: '10:00', recipe_ids: [stew.id],
  });
  expect(created.status).toBe(201);
  await page.goto(`/sessions/${created.body.id}`);

  const button = page.getByRole('button', { name: 'Print cook-day sheet' });
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  expect(download.suggestedFilename()).toBe('cook-day-2026-12-20-rivera-household.pdf');
  const bytes = fs.readFileSync(await download.path());
  expect(bytes.subarray(0, 4).toString()).toBe('%PDF');
  expect(bytes.length).toBeGreaterThan(1000);
  await expectNoSidewaysScroll(page);
  expect(errors).toEqual([]);

  // With no signal there is nothing to fetch: it says so.
  await context.setOffline(true);
  await button.click();
  await expect(page.getByText(/the cook-day sheet needs a connection/)).toBeVisible();
  await context.setOffline(false);
});
