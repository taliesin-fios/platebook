// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

test('a chef adds a client with the form, by its labels, and sees the allergy', async ({ page, chef }) => {
  const errors = watchErrors(page);
  await page.goto('/clients/new');
  await page.getByLabel(/Full Name/).fill('Haddad Household');
  await page.getByLabel('Email').fill('haddad@example.test');
  await page.getByLabel('Phone').fill('(555) 010-2030');
  await page.getByRole('button', { name: /Sesame/ }).first().click();
  await page.getByLabel(/Foods to Avoid/).fill('cilantro');
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: 'Create Client' }).click();
  await page.waitForURL(/\/clients\/\d+$/);
  await expect(page.getByText('Haddad Household').first()).toBeVisible();
  await expect(page.getByText(/Sesame/).first()).toBeVisible();

  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const saved = (await chef.api('GET', `/api/clients/${id}`)).body;
  expect(saved.email).toBe('haddad@example.test');
  expect(saved.allergens).toContain('Sesame');
  expect(saved.disliked_foods).toBe('cilantro');
  expect(errors).toEqual([]);
});

test('a household can\'t be saved with a negative number of people', async ({ chef }) => {
  const bad = await chef.api('POST', '/api/clients', { name: 'Negative Household', adults: -1, children: -2 });
  expect(bad.status, JSON.stringify(bad.body)).toBe(400);
});

test('a chef writes a recipe with the editor and scales it on the recipe page', async ({ page, chef }) => {
  await page.goto('/recipes/new');
  await page.getByLabel(/Recipe Name/).fill('Lentil Soup');
  await page.getByLabel('Prep (min)').fill('15');
  await page.getByLabel('Cook (min)').fill('40');
  await page.getByRole('group', { name: 'Hold quality' }).getByRole('button', { name: '4 of 5 stars' }).click();
  await page.getByRole('button', { name: /Add Ingredient/ }).click();
  await page.getByPlaceholder('Name…').last().fill('red lentils');
  await page.getByPlaceholder('e.g. 2 cups').last().fill('2 cups');
  await page.getByRole('button', { name: 'Save', exact: true }).first().click();
  await page.waitForURL(/\/recipes\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const saved = (await chef.api('GET', `/api/recipes/${id}`)).body;
  expect(saved.name).toBe('Lentil Soup');
  expect(saved.hold_quality).toBe(4);
  expect(saved.prep_time_min).toBe(15);
  expect(saved.ingredients.map((i) => i.name)).toContain('red lentils');

  // Doubling the servings doubles the amounts shown.
  const base = Number(saved.servings_base) || 4;
  await expect(page.getByText(/2\s*cups/).first()).toBeVisible();
  for (let i = 0; i < base; i++) await page.getByRole('button', { name: 'More servings' }).click();
  await expect(page.getByText(/4\s*cups/).first()).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test('a chef deletes a client from its page, is warned about a booked session, and can undo', async ({ page, chef }) => {
  const client = await chef.api('POST', '/api/clients', { name: 'Leaving Household' });
  const s = await chef.api('POST', '/api/sessions', { client_id: client.body.id, session_date: '2099-01-15' });
  expect(s.status).toBe(201);

  // The list's swipe-only buttons stay out of the keyboard's way...
  await page.goto('/clients');
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

  // ...and the client's own page offers Delete with a mouse or keyboard.
  await page.goto(`/clients/${client.body.id}`);
  await page.getByRole('button', { name: 'Delete client' }).click();
  await expect(page.getByText(/still have a session booked for a later date/)).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForURL(/\/clients$/);
  await expect(page.getByText('Leaving Household deleted')).toBeVisible();
  await expect(page.getByText('No clients yet')).toBeVisible();
  expect((await chef.api('GET', `/api/clients/${client.body.id}`)).status).toBe(404);

  await page.getByRole('button', { name: 'Undo' }).click();
  await page.waitForURL(new RegExp(`/clients/${client.body.id}$`));
  await expect(page.getByText('Leaving Household').first()).toBeVisible();
});

test('a chef deletes their own account with email and password, and it is gone', async ({ page, chef }) => {
  await page.goto('/settings');
  await page.getByRole('button', { name: /Delete My Account/ }).click();
  await page.locator('#delete-account-email').fill(chef.email);
  await page.locator('#delete-account-password').fill(chef.password);
  await page.getByRole('button', { name: 'Delete Permanently' }).click();
  await page.waitForURL((u) => !/settings/.test(u));
  expect((await chef.api('GET', '/api/auth/me')).status).toBe(401);
  const login = await chef.api('POST', '/api/auth/login', { email: chef.email, password: chef.password });
  expect(login.status).not.toBe(200);
  // The public booking page is gone too, even for a browser still holding the
  // deleted account's cookie.
  const profile = await chef.api('GET', `/api/public/${chef.slug}/settings`);
  expect(profile.status).toBe(404);
});

test('a chef deletes a recipe from its page and can undo; one used in a session says why it stays', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const spare = await chef.api('POST', '/api/recipes', { name: 'Charred Leek Gratin', category: 'Mains' });
  expect(spare.status, JSON.stringify(spare.body)).toBe(201);

  await page.goto(`/recipes/${spare.body.id}`);
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForURL(/\/recipes$/);
  await expect(page.getByText('Charred Leek Gratin deleted')).toBeVisible();
  expect((await chef.api('GET', '/api/recipes')).body.some(r => r.id === spare.body.id)).toBe(false);

  await page.getByRole('button', { name: 'Undo' }).click();
  await page.waitForURL(new RegExp(`/recipes/${spare.body.id}$`));
  await expect.poll(async () =>
    (await chef.api('GET', '/api/recipes')).body.some(r => r.id === spare.body.id)).toBe(true);

  // Back after a delete doesn't land on the deleted recipe as if it were
  // still there; opened another way, a deleted recipe says so and can be
  // restored.
  const gone = await chef.api('POST', '/api/recipes', { name: 'Burnt Fig Jam', category: 'Desserts' });
  await page.goto('/recipes');
  await page.goto(`/recipes/${gone.body.id}`);
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForURL(/\/recipes$/);
  await page.goBack();
  await expect(page).not.toHaveURL(new RegExp(`/recipes/${gone.body.id}$`));
  await page.goto(`/recipes/${gone.body.id}`);
  await expect(page.getByText('This recipe was deleted.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete recipe' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Restore recipe' }).click();
  await expect(page.getByText('This recipe was deleted.')).toHaveCount(0);
  await expect.poll(async () =>
    (await chef.api('GET', '/api/recipes')).body.some(r => r.id === gone.body.id)).toBe(true);

  // A recipe on a session can't be deleted; the chef is told why, not "could not".
  const client = await chef.api('POST', '/api/clients', { name: 'Lindqvist Household' });
  const used = await chef.api('POST', '/api/recipes', { name: 'Saffron Rice', category: 'Sides' });
  const session = await chef.api('POST', '/api/sessions', {
    client_id: client.body.id, session_date: '2027-01-15', recipe_ids: [used.body.id],
  });
  expect(session.status, JSON.stringify(session.body)).toBe(201);
  await page.goto(`/recipes/${used.body.id}`);
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText(/used in 1 session/)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/recipes/${used.body.id}$`));
  expect(errors.filter(e => !/409/.test(e))).toEqual([]);
});
