// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

// "Today" on the Dashboard comes from the server's clock in the account's
// time zone; give the account the browser's zone so both agree.
async function setUp(chef) {
  const tz = await chef.api('PUT', '/api/settings', { timezone: 'America/Los_Angeles' });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const client = await chef.api('POST', '/api/clients', { name: 'Nguyen Household', serving_size: 4 });
  expect(client.status).toBe(201);
  const recipe = await chef.api('POST', '/api/recipes', {
    name: 'Market Curry', servings_base: 4, ingredients: [{ name: 'chickpeas', qty_4_serving: '2 cans' }],
  });
  expect(recipe.status).toBe(201);
  return { client: client.body, recipe: recipe.body };
}

test('a chef turns on home kitchen limits, marks sessions made at home, sees them on the Dashboard and is warned before going over', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const { client, recipe } = await setUp(chef);
  const today = await localToday(page);

  // Off by default; nothing on the Dashboard.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Home kitchen limits' })).toHaveCount(0);

  // Turning it on fills in California's 2026 limits, editable, with the caveats.
  await page.goto('/settings');
  const toggle = page.getByRole('checkbox', { name: /Track home kitchen limits/ });
  await expect(toggle).not.toBeChecked();
  await expect(page.getByLabel('Meals per day')).toHaveCount(0);
  await toggle.check();
  await expect(page.getByLabel('Meals per day')).toHaveValue('30');
  await expect(page.getByLabel('Meals per week')).toHaveValue('90');
  await expect(page.getByLabel('Annual gross sales ($)')).toHaveValue('110442');
  await expect(page.getByText(/California's 2026 limits for home kitchen permits/)).toBeVisible();
  await expect(page.getByText(/Check your county permit/)).toBeVisible();
  await expect(page.getByText(/Menustead tracks these limits as a guide and doesn't check legal compliance/)).toBeVisible();
  await expect(page.getByTestId('settings-home-kitchen-counting')).toContainText('only sessions marked “Made in my home kitchen” count');
  await expect(page.getByText(/Sales: all paid invoices this calendar year/)).toBeVisible();
  await expect(page.getByText('Monday to Sunday')).toBeVisible();
  await expectNoSidewaysScroll(page);
  // A typo is refused with a message.
  await page.getByLabel('Meals per day').fill('3.5');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText(/Meals per day must be a whole number/)).toBeVisible();
  await page.getByLabel('Meals per day').fill('30');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.home_kitchen)
    .toEqual({ enabled: true, meals_per_day: 30, meals_per_week: 90, annual_sales: 110442 });

  // 25 meals already booked today in the home kitchen, and one session that
  // isn't marked either way (like those from before the limits): not counted.
  const booked = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: today, serving_size: 5, meals_served: 25, prepared_at_home: true,
    recipe_ids: [recipe.id],
  });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const older = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: today, serving_size: 4, recipe_ids: [recipe.id],
  });
  expect(older.status, JSON.stringify(older.body)).toBe(201);
  expect(older.body.prepared_at_home).toBe(null);

  // The Dashboard card: figures, bars with text and the status in words.
  await page.goto('/');
  const card = page.getByTestId('home-kitchen-card');
  await expect(card.getByRole('heading', { name: 'Home kitchen limits' })).toBeVisible();
  const day = card.getByTestId('home-kitchen-day');
  await expect(day).toContainText('25 of 30');
  await expect(day).toContainText('Getting close · 5 left');
  await expect(card.getByRole('progressbar', { name: 'Meals today' })).toHaveAttribute('aria-valuetext', '25 of 30: Getting close, 5 left');
  await expect(card.getByTestId('home-kitchen-week')).toContainText('25 of 90');
  await expect(card.getByTestId('home-kitchen-week')).toContainText('(Monday to Sunday)');
  await expect(card.getByTestId('home-kitchen-sales')).toContainText('$0 of $110,442');
  await expect(card.getByTestId('home-kitchen-sales')).toContainText('All paid invoices this year');
  const counting = card.getByTestId('home-kitchen-counting');
  await expect(counting).toContainText('Meals count only for sessions marked “Made in my home kitchen”');
  await expect(counting).toContainText('1 session this week isn’t marked yet.');
  await expectNoSidewaysScroll(page);

  // A new session that would go over today's limit: warned, not blocked.
  await page.goto('/sessions/new');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByLabel(/^Date/).fill(today);
  // Made in my home kitchen: shown with the limits on, ticked by default.
  const atHome = page.getByRole('checkbox', { name: 'Made in my home kitchen' });
  await expect(atHome).toBeChecked();
  const meals = page.getByLabel('Meals served');
  await expect(meals).toHaveAttribute('placeholder', 'Same as servings (4)');
  // Blank counts the 4 servings: 29, under the limit.
  await expect(page.getByTestId('home-kitchen-warning')).toHaveCount(0);
  await meals.fill('6');
  const warning = page.getByTestId('home-kitchen-warning');
  await expect(warning).toContainText('This makes 31 meals on');
  await expect(warning).toContainText('over your limit of 30 a day');
  await expect(warning).toContainText('You can still save.');
  await expectNoSidewaysScroll(page);
  // Cooked in the client's kitchen instead: nothing counts, no warning.
  await atHome.uncheck();
  await expect(page.getByTestId('home-kitchen-warning')).toHaveCount(0);
  await expect(page.getByLabel('Meals served')).toHaveCount(0);
  await atHome.check();
  await expect(meals).toHaveValue('6');
  await expect(warning).toContainText('This makes 31 meals on');
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByRole('checkbox', { name: /Market Curry/ }).click();
  await page.getByRole('button', { name: 'Next → (1 dish)' }).click();
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByTestId('home-kitchen-warning')).toContainText('over your limit of 30 a day');
  await page.getByRole('button', { name: 'Create Session' }).click();
  await page.waitForURL(/\/sessions\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const created = (await chef.api('GET', `/api/sessions/${id}`)).body;
  expect(created.meals_served).toBe(6);
  expect(created.prepared_at_home).toBe(1);
  await expect(page.getByTestId('session-prepared-at-home')).toHaveText('Yes');

  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-day')).toContainText('31 of 30');
  await expect(page.getByTestId('home-kitchen-day')).toContainText('Over the limit · 1 over');
  await expect(page.getByTestId('home-kitchen-day')).toHaveAttribute('data-status', 'over');

  // Editing the session: the check leaves its own meals out.
  await page.goto(`/sessions/${id}`);
  await page.getByRole('button', { name: 'Edit costs' }).click();
  const edit = page.getByLabel('Meals Served');
  await expect(edit).toHaveValue('6');
  await expect(page.getByTestId('home-kitchen-warning')).toContainText('This makes 31 meals on');
  await edit.fill('2');
  await expect(page.getByTestId('home-kitchen-warning')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Costs updated')).toBeVisible();
  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-day')).toContainText('27 of 30');

  // Saving the older session's costs without marking it keeps it unmarked,
  // and a meals value left in the hidden input (typed, then unticked) doesn't
  // stop the save.
  await page.goto(`/sessions/${older.body.id}`);
  await page.getByRole('button', { name: 'Edit costs' }).click();
  const unmarked = page.getByRole('checkbox', { name: 'Made in my home kitchen' });
  await expect(unmarked).not.toBeChecked();
  await unmarked.check();
  await page.getByLabel('Meals Served').fill('5000');
  await unmarked.uncheck();
  await expect(page.getByLabel('Meals Served')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Costs updated')).toBeVisible();
  await expect(page.getByTestId('session-prepared-at-home')).toHaveText('Not marked (not counted)');
  const stillUnmarked = (await chef.api('GET', `/api/sessions/${older.body.id}`)).body;
  expect(stillUnmarked.prepared_at_home).toBe(null);
  expect(stillUnmarked.meals_served).toBe(null);
  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-counting')).toContainText('1 session this week isn’t marked yet.');

  // Marking the older session: unticked until the chef ticks it.
  await page.goto(`/sessions/${older.body.id}`);
  await expect(page.getByTestId('session-prepared-at-home')).toHaveText('Not marked (not counted)');
  await page.getByRole('button', { name: 'Edit costs' }).click();
  const mark = page.getByRole('checkbox', { name: 'Made in my home kitchen' });
  await expect(mark).not.toBeChecked();
  await expect(page.getByLabel('Meals Served')).toHaveCount(0);
  await mark.check();
  // Its 4 servings would make 31.
  await expect(page.getByTestId('home-kitchen-warning')).toContainText('This makes 31 meals on');
  await page.getByLabel('Meals Served').fill('3');
  await expect(page.getByTestId('home-kitchen-warning')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Costs updated')).toBeVisible();
  await expect(page.getByTestId('session-prepared-at-home')).toHaveText('Yes');
  expect((await chef.api('GET', `/api/sessions/${older.body.id}`)).body.prepared_at_home).toBe(1);
  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-day')).toContainText('30 of 30');
  await expect(page.getByTestId('home-kitchen-counting')).not.toContainText('marked yet');

  // Turning it off hides the card and the field.
  await page.goto('/settings');
  await page.getByRole('checkbox', { name: /Track home kitchen limits/ }).uncheck();
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.home_kitchen.enabled).toBe(false);
  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-card')).toHaveCount(0);
  await page.goto('/sessions/new');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByLabel(/^Date/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Made in my home kitchen' })).toHaveCount(0);
  await expect(page.getByLabel('Meals served')).toHaveCount(0);
  expect(errors).toEqual([]);
});
