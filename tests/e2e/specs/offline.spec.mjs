// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, localToday, watchErrors } from './fixtures.mjs';

// These tests are about the service worker, which the config blocks elsewhere.
test.use({ serviceWorkers: 'allow' });

/** The offline copies this browser holds: key and grocery line count (null = none saved). */
const savedCopies = (page) => page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('menustead-offline', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('sessions', { keyPath: 'key' });
  req.onerror = () => resolve([]);
  req.onsuccess = () => {
    const db = req.result;
    const all = db.transaction('sessions', 'readonly').objectStore('sessions').getAll();
    all.onsuccess = () => {
      resolve(all.result.map((s) => ({
        key: s.key, grocery: s.grocery ? s.grocery.length : null, prefetched: !!s.prefetched, json: JSON.stringify(s),
      })));
      db.close();
    };
  };
}));

async function seedSession(chef, date, name = 'Okafor Household') {
  const client = await chef.api('POST', '/api/clients', {
    name, email: `${name.split(' ')[0].toLowerCase()}@example.test`, serving_size: 4,
  });
  expect(client.status).toBe(201);
  const recipe = await chef.api('POST', '/api/recipes', {
    name: 'Harvest Stew', servings_base: 4, prep_time_min: 20, cook_time_min: 40,
    ingredients: [{ name: 'carrots', qty_4_serving: '2 cups' }, { name: 'celery', qty_4_serving: '3 stalks' }],
  });
  expect(recipe.status).toBe(201);
  const session = await chef.api('POST', '/api/sessions', {
    client_id: client.body.id, session_date: date, session_time: '17:00', serving_size: 4,
    recipe_ids: [recipe.body.id], chef_notes: 'Side door, the code is on the fridge note',
  });
  expect(session.status, JSON.stringify(session.body)).toBe(201);
  const list = await chef.api('POST', `/api/sessions/${session.body.id}/grocery/generate`, {});
  expect(list.status).toBe(200);
  return session.body;
}

test('a session and its grocery list open offline once viewed, read-only; sign-out deletes the copy and the worker', async ({ page, context, chef }) => {
  const errors = watchErrors(page);
  const session = await seedSession(chef, await localToday(page, 1));

  // Online: open the session and its grocery list (this saves the copy), with
  // the service worker installed and in control.
  await page.goto(`/sessions/${session.id}`);
  await expect(page.getByText('Side door, the code is on the fridge note')).toBeVisible();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.getByRole('button', { name: 'Grocery', exact: true }).click();
  await expect(page.getByText('carrots')).toBeVisible();
  await expect.poll(async () => (await savedCopies(page)).map((c) => [c.key, c.grocery]))
    .toEqual([[`${chef.id}:${session.id}`, 2]]);
  // Only what the page shows: not the client's email.
  expect((await savedCopies(page))[0].json).not.toContain('okafor@example.test');

  // No signal: the page still opens, from the cached app and the saved copy.
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText(/Offline — showing what you last saw at \d{1,2}:\d{2} [AP]M/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Okafor Household' })).toBeVisible();
  await expect(page.getByText('Side door, the code is on the fridge note')).toBeVisible();
  await expect(page.getByText('Harvest Stew')).toBeVisible();
  await expect(page.getByRole('button', { name: /Mark as Completed/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit costs' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Grocery', exact: true }).click();
  await expect(page.getByText('carrots')).toBeVisible();
  await expect(page.getByText('celery')).toBeVisible();
  await expect(page.getByText(/Ticking items off needs a connection/)).toBeVisible();

  // Another page: a friendly offline page that links to what's saved.
  await page.goto('/clients');
  await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
  await expect(page.getByText('This page needs a connection.')).toBeVisible();
  await page.getByRole('link', { name: /Okafor Household/ }).click();
  await expect(page.getByText(/Offline — showing what you last saw/)).toBeVisible();

  // Back online: the live page again, editable.
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: 'Edit costs' })).toBeVisible();
  await expect(page.getByText(/Offline — showing/)).toHaveCount(0);

  // Signing out deletes every saved copy from the device.
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Sign Out' }).click();
  await page.waitForURL(/\/login$/);
  expect(await savedCopies(page)).toEqual([]);
  // ...and the service worker with its cached copy of the app (the next sign-in registers it again).
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
  expect(await page.evaluate(() => caches.keys())).toEqual([]);

  // Offline errors are expected above (failed fetches); nothing else.
  const unexpected = errors.filter((e) => !/net::ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/.test(e));
  expect(unexpected).toEqual([]);
});

test('the Dashboard saves today’s and tomorrow’s sessions ahead: one never opened here, and its grocery list, open offline; sign-out deletes them', async ({ page, context, chef }) => {
  const errors = watchErrors(page);
  const tomorrow = await seedSession(chef, await localToday(page, 1), 'Maple Household');
  // Next week's is not saved ahead.
  await seedSession(chef, await localToday(page, 6), 'Birch Household');

  // Online: only the Dashboard, with the service worker in control.
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await expect.poll(async () => (await savedCopies(page)).map((c) => [c.key, c.grocery, c.prefetched]))
    .toEqual([[`${chef.id}:${tomorrow.id}`, 2, true]]);
  const copy = (await savedCopies(page))[0].json;
  expect(copy).not.toContain('maple@example.test');

  // No signal: the session that was never opened here opens from its saved copy.
  await context.setOffline(true);
  await page.goto(`/sessions/${tomorrow.id}`);
  await expect(page.getByText(/Offline — showing the copy saved ahead at \d{1,2}:\d{2} [AP]M/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Maple Household' })).toBeVisible();
  await expect(page.getByText('Side door, the code is on the fridge note')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit costs' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Grocery', exact: true }).click();
  await expect(page.getByText('carrots')).toBeVisible();
  await expect(page.getByText('celery')).toBeVisible();

  // The offline page lists it, labelled as saved ahead; next week's isn't there.
  await page.goto('/clients');
  await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Maple Household/ })).toBeVisible();
  await expect(page.getByText(/Saved ahead at \d{1,2}:\d{2} [AP]M · with its grocery list/)).toBeVisible();
  await expect(page.getByRole('link', { name: /Birch Household/ })).toHaveCount(0);

  // Back online, signing out deletes the copies saved ahead too.
  await context.setOffline(false);
  await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible({ timeout: 20_000 });
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Sign Out' }).click();
  await page.waitForURL(/\/login$/);
  expect(await savedCopies(page)).toEqual([]);

  const unexpected = errors.filter((e) => !/net::ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/.test(e));
  expect(unexpected).toEqual([]);
});

test('the app is installable: manifest, icons and a service worker', async ({ page, chef }) => {
  const manifest = await page.request.get('/manifest.webmanifest');
  expect(manifest.status()).toBe(200);
  expect(manifest.headers()['content-type']).toBe('application/manifest+json');
  const body = await manifest.json();
  expect(body.name).toBe('Menustead');
  expect(body.display).toBe('standalone');
  for (const icon of body.icons) {
    const res = await page.request.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
  }
  const sw = await page.request.get('/sw.js');
  expect(sw.status()).toBe(200);
  expect(sw.headers()['cache-control']).toBe('no-cache');
  // The worker never takes /api/* into its cache.
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  const cached = await page.evaluate(async () => {
    const urls = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) urls.push(new URL(req.url).pathname);
    }
    return urls;
  });
  expect(cached).toContain('/index.html');
  expect(cached.some((u) => u.startsWith('/assets/'))).toBe(true);
  expect(cached.filter((u) => u.startsWith('/api/'))).toEqual([]);
  expect(chef.id).toBeGreaterThan(0);
});

// The server can't be reached although the browser thinks it's online: a
// deploy's 502s, or Wi-Fi with no internet (a captive portal, no DNS). No
// service worker here: page loads reach the server, and only the "who am I"
// check fails, the way those look to the app.
test.describe('server unreachable while the browser is online', () => {
  test.use({ serviceWorkers: 'block' });

  const NOTE = 'Side door, the code is on the fridge note';

  /** Opens the session online, so this device keeps its copy. */
  async function openOnce(page, chef) {
    const session = await seedSession(chef, await localToday(page, 1));
    await page.goto(`/sessions/${session.id}`);
    await expect(page.getByText(NOTE)).toBeVisible();
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    return session;
  }

  /** For `ms`, the saved copy must stay on screen (no "Loading…" flicker), checked every 250 ms. */
  async function staysReadable(page, ms) {
    for (let waited = 0; waited < ms; waited += 250) {
      await expect(page.getByText(NOTE)).toBeVisible({ timeout: 200 });
      await expect(page.getByText('Loading…')).toHaveCount(0, { timeout: 200 });
      await page.waitForTimeout(250);
    }
  }

  test('a 502 from /api/auth/me shows the saved copy, asks again only on a backoff, and recovers', async ({ page, chef }) => {
    await openOnce(page, chef);

    let calls = 0;
    await page.route('**/api/auth/me', (route) => {
      calls += 1;
      return route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad gateway' });
    });
    await page.reload();
    await expect(page.getByText(/Offline — showing what you last saw at \d{1,2}:\d{2} [AP]M/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();

    // No loop: one check in four seconds (the next is 15 s after the failure),
    // and the copy stayed readable the whole time.
    await staysReadable(page, 4_000);
    expect(calls).toBe(1);

    // The deploy finishes: the backoff's next check gets back into the live page by itself.
    await page.unroute('**/api/auth/me');
    await expect(page.getByRole('button', { name: 'Edit costs' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Offline — showing/)).toHaveCount(0);
    expect(calls).toBe(1);
  });

  test('a dropped connection to /api/auth/me shows the offline page, and "Try again" asks once per tap', async ({ page, chef }) => {
    await openOnce(page, chef);

    let calls = 0;
    await page.route('**/api/auth/me', (route) => {
      calls += 1;
      return route.abort('namenotresolved');
    });
    await page.goto('/clients');
    await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Okafor Household/ })).toBeVisible();
    await page.waitForTimeout(3_000);
    expect(calls).toBe(1);

    // Still unreachable: one more check, and the offline page stays.
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => calls).toBe(2);
    await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
    await page.waitForTimeout(1_000);
    expect(calls).toBe(2);

    // Reachable again: the tap gets back into the live page.
    await page.unroute('**/api/auth/me');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'You’re offline' })).toHaveCount(0);
  });

  test('the saved copy gives way to "Session not found" once the server answers that it is gone', async ({ page, chef }) => {
    const session = await openOnce(page, chef);
    const url = `**/api/sessions/${session.id}`;

    // The session can't be reached: its saved copy shows.
    await page.route(url, (route) => route.abort('namenotresolved'));
    await page.reload();
    await expect(page.getByText(/Offline — showing what you last saw/)).toBeVisible();
    await expect(page.getByText(NOTE)).toBeVisible();

    // The server answers now, and the session is gone: no copy, no banner.
    await page.unroute(url);
    await page.route(url, (route) => route.fulfill({
      status: 404, contentType: 'application/json',
      body: JSON.stringify({ error: 'Session not found', code: 'NOT_FOUND' }),
    }));
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('Session not found', { exact: true })).toBeVisible();
    await expect(page.getByText(/Offline — showing/)).toHaveCount(0);
    await expect(page.getByText(NOTE)).toHaveCount(0);
  });

  test('moving to another session (Clone) never saves the first one’s grocery list as the new one’s', async ({ page, chef }) => {
    const session = await openOnce(page, chef);
    await page.getByRole('button', { name: 'Grocery', exact: true }).click();
    await expect(page.getByText('carrots')).toBeVisible();
    await expect.poll(async () => (await savedCopies(page)).map((c) => c.grocery)).toEqual([2]);

    // Back to the overview, then clone: the page stays mounted and moves to the copy.
    await page.getByRole('button', { name: 'Overview', exact: true }).click();
    await page.getByRole('button', { name: /Repeat/ }).click();
    await page.getByRole('button', { name: /\+1 week/ }).click();
    await page.waitForURL((url) => /^\/sessions\/\d+$/.test(url.pathname) && url.pathname !== `/sessions/${session.id}`);
    const cloneId = Number(new URL(page.url()).pathname.split('/').pop());
    await expect.poll(async () => (await savedCopies(page)).map((c) => c.key).sort())
      .toEqual([`${chef.id}:${cloneId}`, `${chef.id}:${session.id}`].sort());
    // Give a wrong save every chance to land.
    await page.waitForTimeout(1_000);
    const byKey = Object.fromEntries((await savedCopies(page)).map((c) => [c.key, c.grocery]));
    expect(byKey[`${chef.id}:${session.id}`]).toBe(2);
    // The clone's list was never opened here, so it has no saved copy.
    expect(byKey[`${chef.id}:${cloneId}`]).toBeNull();
  });
});
