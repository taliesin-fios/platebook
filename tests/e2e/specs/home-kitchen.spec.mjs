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

test('a chef turns on home kitchen limits, sees them on the Dashboard and is warned before going over', async ({ page, chef }) => {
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
  await expect(page.getByText(/doesn't check legal compliance/)).toBeVisible();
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

  // 25 meals already booked today.
  const booked = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: today, serving_size: 5, meals_served: 25, recipe_ids: [recipe.id],
  });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);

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
  await expectNoSidewaysScroll(page);

  // A new session that would go over today's limit: warned, not blocked.
  await page.goto('/sessions/new');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByLabel(/^Date/).fill(today);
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
  await page.getByRole('button', { name: 'Next →' }).click();
  await page.getByRole('checkbox', { name: /Market Curry/ }).click();
  await page.getByRole('button', { name: 'Next → (1 dish)' }).click();
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByTestId('home-kitchen-warning')).toContainText('over your limit of 30 a day');
  await page.getByRole('button', { name: 'Create Session' }).click();
  await page.waitForURL(/\/sessions\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  expect((await chef.api('GET', `/api/sessions/${id}`)).body.meals_served).toBe(6);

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

  // Turning it off hides the card and the field.
  await page.goto('/settings');
  await page.getByRole('checkbox', { name: /Track home kitchen limits/ }).uncheck();
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  expect((await chef.api('GET', '/api/settings')).body.home_kitchen.enabled).toBe(false);
  await page.goto('/');
  await expect(page.getByTestId('home-kitchen-card')).toHaveCount(0);
  expect(errors).toEqual([]);
});
