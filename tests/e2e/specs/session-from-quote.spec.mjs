// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

const course = (name, recipeIds) => ({ name, recipe_ids: recipeIds, food_cost_per_guest: 6 });

async function seedAcceptedQuote(chef, eventDate) {
  const client = (await chef.api('POST', '/api/clients', {
    name: 'Morgan Party', email: 'morgan@example.test', allergens: ['Peanuts'], serving_size: 2,
  })).body;
  const stew = (await chef.api('POST', '/api/recipes', {
    name: 'Harvest Stew', servings_base: 4, ingredients: [{ name: 'carrots', qty_4_serving: '2 cups' }],
  })).body;
  const satay = (await chef.api('POST', '/api/recipes', {
    name: 'Peanut Satay', servings_base: 4, ingredients: [{ name: 'peanut butter', qty_4_serving: '1 cup' }],
  })).body;
  const tart = (await chef.api('POST', '/api/recipes', { name: 'Old Lemon Tart', servings_base: 4 })).body;
  const quote = await chef.api('POST', '/api/quotes', {
    client_id: client.id,
    status: 'accepted',
    event_name: 'Birthday dinner',
    event_date: eventDate,
    message: '',
    inputs: {
      guests: 8,
      courses: [course('Main', [stew.id]), course('Sides', [satay.id, tart.id])],
      labour_hours: 4, hourly_rate: 40, extras: [], travel_miles: 0, travel_rate: 0, margin_pct: 30,
      price_per_guest: null, round_to: 5, service_fee_pct: 0, tax_pct: 0, deposit_mode: 'percent', deposit_value: 25,
    },
  });
  expect(quote.status, JSON.stringify(quote.body)).toBe(201);
  // Removed after the quote was written: the booking leaves it out and says so.
  expect((await chef.api('DELETE', `/api/recipes/${tart.id}`)).status).toBe(200);
  return { client, stew, satay, quote: quote.body };
}

test('an accepted quote books a session, and the allergen acknowledgement is still required', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const eventDate = await localToday(page, 10);
  const { client, stew, satay, quote } = await seedAcceptedQuote(chef, eventDate);

  // Only an accepted quote offers it, next to the invoice draft.
  await page.goto(`/quotes/${quote.id}`);
  await expect(page.getByRole('button', { name: 'Make invoice draft' })).toBeVisible();
  await page.getByLabel('Status', { exact: true }).selectOption('sent');
  await expect(page.getByRole('button', { name: 'Book a session' })).toHaveCount(0);
  await page.getByLabel('Status', { exact: true }).selectOption('accepted');
  await page.getByRole('button', { name: 'Book a session' }).click();

  // The wizard opens filled in from the quote.
  await page.waitForURL(/\/sessions\/new\?/);
  const url = new URL(page.url());
  expect(url.searchParams.get('client_id')).toBe(String(client.id));
  expect(url.searchParams.get('date')).toBe(eventDate);
  expect(url.searchParams.get('servings')).toBe('8');
  expect(url.searchParams.get('quote')).toBe(String(quote.id));
  await expect(page.getByTestId('session-from-quote')).toContainText('Filled in from your quote \u201cBirthday dinner\u201d');
  await expect(page.getByText('1 dish from the quote isn\u2019t in your recipes any more.')).toBeVisible();
  await expect(page.getByLabel('Client')).toHaveValue(String(client.id));
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: 'Next →' }).click();

  await expect(page.getByLabel(/^Date/)).toHaveValue(eventDate);
  // The quote's 8 guests, not the client's household of 2.
  await expect(page.getByLabel('Servings', { exact: true })).toHaveValue('8');
  await page.getByRole('button', { name: 'Next →' }).click();

  // Both dishes are chosen; the satay stays in view with its allergen flagged.
  await expect(page.getByRole('checkbox', { name: /Harvest Stew/ })).toHaveAttribute('aria-checked', 'true');
  const satayCard = page.getByRole('checkbox', { name: /Peanut Satay/ });
  await expect(satayCard).toHaveAttribute('aria-checked', 'true');
  await expect(satayCard).toContainText(/Contains: peanuts/i);
  await page.getByRole('button', { name: 'Next → (2 dishes)' }).click();
  await page.getByRole('button', { name: 'Next →' }).click();

  // Review: the conflict must be acknowledged before the session can be made.
  await expect(page.getByText('Allergen Conflict Detected')).toBeVisible();
  const create = page.getByRole('button', { name: 'Create Session' });
  await expect(create).toBeDisabled();
  // The server refuses the same dishes without the acknowledgement, too.
  const refused = await chef.api('POST', '/api/sessions', {
    client_id: client.id, session_date: eventDate, serving_size: 8, recipe_ids: [stew.id, satay.id],
  });
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('ALLERGEN_CONFLICT');

  await page.getByRole('checkbox', { name: /acknowledge this allergen conflict/ }).check();
  await create.click();
  await page.waitForURL(/\/sessions\/\d+$/);
  const sessionId = Number(new URL(page.url()).pathname.split('/').pop());
  const saved = (await chef.api('GET', `/api/sessions/${sessionId}`)).body;
  expect(saved.client_id).toBe(client.id);
  expect(saved.session_date).toBe(eventDate);
  expect(saved.serving_size).toBe(8);
  expect(saved.dishes.map((d) => d.id).sort((a, b) => a - b)).toEqual([stew.id, satay.id].sort((a, b) => a - b));

  // Back on the quote, a second booking is called what it is, and the
  // wizard warns before double-booking the client.
  await page.goto(`/quotes/${quote.id}`);
  await expect(page.getByTestId('quote-booked')).toContainText('already has a session on this date');
  await page.getByRole('button', { name: 'Book another session' }).click();
  await page.waitForURL(/\/sessions\/new\?/);
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByText('Morgan Party already has a session on this date.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open it' })).toHaveAttribute('href', `/sessions/${sessionId}`);
  expect(errors).toEqual([]);
});

test('a quote is duplicated as a new draft, and ids from another address are ignored', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const eventDate = await localToday(page, 12);
  const { client, stew, quote } = await seedAcceptedQuote(chef, eventDate);

  // Changes not yet saved go into the copy; the accepted original stays as
  // the client agreed to it.
  await page.goto(`/quotes/${quote.id}`);
  await page.getByLabel('Event', { exact: true }).fill('Birthday dinner for 20');
  await page.getByLabel('Guests', { exact: true }).fill('20');
  await expect(page.getByRole('button', { name: 'Save quote' })).toBeEnabled();
  await page.getByRole('button', { name: 'Duplicate as a new draft' }).click();
  await expect(page.getByText('Copied as a new draft with your changes. The original quote is unchanged.')).toBeVisible();
  await page.waitForURL((u) => /\/quotes\/\d+$/.test(u.pathname) && !u.pathname.endsWith(`/${quote.id}`));
  await expect(page.getByLabel('Event', { exact: true })).toHaveValue('Birthday dinner for 20 (copy)');
  await expect(page.getByLabel('Guests', { exact: true })).toHaveValue('20');
  await expect(page.getByLabel('Status', { exact: true })).toHaveValue('draft');
  await expect(page.getByRole('button', { name: /Book (a|another) session/ })).toHaveCount(0);
  const copyId = Number(new URL(page.url()).pathname.split('/').pop());
  const copy = (await chef.api('GET', `/api/quotes/${copyId}`)).body;
  expect(copy.client_id).toBe(client.id);
  expect(copy.invoice).toBeNull();
  expect(copy.inputs.guests).toBe(20);
  expect(copy.inputs.courses.map((c) => c.recipe_ids)).toEqual(quote.inputs.courses.map((c) => c.recipe_ids));
  const original = (await chef.api('GET', `/api/quotes/${quote.id}`)).body;
  expect(original.status).toBe('accepted');
  expect(original.event_name).toBe('Birthday dinner');
  expect(original.inputs.guests).toBe(8);

  // A saved quote with no changes is copied as saved.
  await page.goto(`/quotes/${quote.id}`);
  await expect(page.getByRole('button', { name: 'Saved' })).toBeDisabled();
  await page.getByRole('button', { name: 'Duplicate as a new draft' }).click();
  await page.waitForURL((u) => /\/quotes\/\d+$/.test(u.pathname) && ![`/${quote.id}`, `/${copyId}`].some((p) => u.pathname.endsWith(p)));
  await expect(page.getByLabel('Event', { exact: true })).toHaveValue('Birthday dinner (copy)');
  await expect(page.getByLabel('Guests', { exact: true })).toHaveValue('8');

  // A hand-made address: junk and ids this account doesn't have are dropped.
  await page.goto(`/sessions/new?client_id=${client.id}&date=2027-02-30&servings=3x&recipes=${stew.id},999999,abc&quote=999999`);
  await expect(page.getByLabel('Client')).toHaveValue(String(client.id));
  await expect(page.getByTestId('session-from-quote')).toHaveCount(0);
  await expect(page.getByText('1 dish from the quote isn\u2019t in your recipes any more.')).toBeVisible();
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByLabel('Servings', { exact: true })).toHaveValue('2'); // the client's household, not "3x"
  expect(errors.filter((e) => !/status of 404/.test(e))).toEqual([]);
});
