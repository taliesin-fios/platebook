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
      resolve(all.result.map((s) => ({ key: s.key, grocery: s.grocery ? s.grocery.length : null, json: JSON.stringify(s) })));
      db.close();
    };
  };
}));

async function seedSession(chef, date) {
  const client = await chef.api('POST', '/api/clients', {
    name: 'Okafor Household', email: 'okafor@example.test', serving_size: 4,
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

test('a session and its grocery list open offline once viewed, read-only; sign-out deletes the copy', async ({ page, context, chef }) => {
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
  // TEMP diagnostics
  await page.waitForTimeout(2000);
  console.log('[offline-diag]', JSON.stringify(await page.evaluate(async () => {
    let me;
    try { me = (await fetch('/api/auth/me')).status; } catch (e) { me = `threw ${e}`; }
    let nav;
    try { nav = (await fetch('/clients', { mode: 'same-origin' })).status; } catch (e) { nav = `threw ${e}`; }
    return { url: location.href, onLine: navigator.onLine, controlled: !!navigator.serviceWorker.controller, me, nav, text: document.body.innerText.slice(0, 400) };
  })), context.serviceWorkers().length);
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

  // Offline errors are expected above (failed fetches); nothing else.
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
