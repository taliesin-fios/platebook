// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

test('a new chef signs up, finishes onboarding and lands on the dashboard', async ({ page, clientIp }) => {
  const errors = watchErrors(page);
  const email = `signup-${process.pid}-${Date.now()}@example.test`;
  await page.goto('/signup');
  await page.getByLabel(/business name/i).fill('E2E Signup Kitchen');
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/^password/i).first().fill('e2e-password-12345');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL(/onboarding/);
  for (let i = 0; i < 10 && /onboarding/.test(page.url()); i++) {
    const done = page.getByRole('button', { name: 'Go to my dashboard' });
    if (await done.count()) { await done.click(); break; }
    await page.getByRole('button', { name: /continue/i }).last().click();
    await page.waitForTimeout(300);
  }
  await page.waitForURL((u) => new URL(u).pathname === '/');
  await expectNoSidewaysScroll(page);
  expect(errors).toEqual([]);

  // Signed out, the app asks to sign in again; signing in brings the dashboard back.
  const headers = { 'x-forwarded-for': clientIp };
  await page.request.post('/api/auth/logout', { headers });
  await page.goto('/sessions');
  await page.waitForURL((u) => !/\/sessions$/.test(new URL(u).pathname));
  const me = await page.request.get('/api/auth/me');
  expect(me.status()).toBe(401);
  const login = await page.request.post('/api/auth/login', { headers, data: { email, password: 'e2e-password-12345' } });
  expect(login.status()).toBe(200);
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/);
});

const PAGES = [
  '/', '/clients', '/clients/new', '/recipes', '/recipes/new', '/recipes/import',
  '/sessions', '/sessions/new', '/templates', '/costs', '/settings', '/guide',
  '/planner', '/calendar', '/intake', '/invoices', '/invoices/new',
];

test('every main page loads at phone width without errors or sideways scroll', async ({ page, chef }) => {
  const errors = watchErrors(page);
  for (const path of PAGES) {
    await test.step(path, async () => {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('main, #root').first()).toBeVisible();
      await expect(page.getByText(/something went wrong/i)).toHaveCount(0);
      await expectNoSidewaysScroll(page);
    });
  }
  expect(errors).toEqual([]);
  expect(chef.id).toBeTruthy();
});

test('unknown pages go home; deleted records show "not found", not a spinner', async ({ page, chef }) => {
  await page.goto('/this-page-does-not-exist');
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/sessions/987654321');
  await expect(page.getByText(/not found/i).first()).toBeVisible();
  await page.goto('/recipes/987654321');
  await expect(page.getByText(/not found/i).first()).toBeVisible();
  expect(chef.id).toBeTruthy();
});
