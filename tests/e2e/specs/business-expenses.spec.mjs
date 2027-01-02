// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

test('a chef adds, edits and deletes an other business expense, and Profit & Loss follows', async ({ page, chef }) => {
  const errors = watchErrors(page);
  // The server's "today" and "this year" in the browser's zone.
  const tz = await chef.api('PUT', '/api/settings', { timezone: 'America/Los_Angeles' });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const today = await localToday(page);
  const year = today.slice(0, 4);

  await page.goto('/costs');
  const card = page.getByRole('region', { name: 'Other business expenses' });
  const pnl = page.locator('.card', { hasText: 'Profit & Loss' });
  await expect(card.getByText(`No other expenses in ${year} yet.`)).toBeVisible();
  await expect(pnl.getByRole('columnheader', { name: 'Other', exact: true })).toHaveCount(0);

  // Add: a date, amount, category and description.
  await card.getByRole('button', { name: 'Add an expense' }).click();
  const form = card.getByRole('form', { name: 'Add an expense' });
  await expect(form.getByLabel('Date paid')).toHaveValue(today);
  // A missing amount is caught before anything is sent.
  await form.getByRole('button', { name: 'Add expense' }).click();
  await expect(form.getByRole('alert')).toHaveText('Enter the amount');
  await expect(form.getByLabel('Amount')).toBeFocused();
  await form.getByLabel('Amount').fill('129.50');
  await form.getByLabel('Category').selectOption('insurance');
  await form.getByLabel('Description').fill('Liability cover');
  await expectNoSidewaysScroll(page);
  await form.getByRole('button', { name: 'Add expense' }).click();

  const row = card.getByRole('listitem').filter({ hasText: 'Liability cover' });
  await expect(row).toContainText('Insurance');
  await expect(row).toContainText('$129.50');
  await expect(card.getByText(`Total counted in ${year}`)).toBeVisible();
  // Profit & Loss takes it off the net: no revenue yet, so -$129.50.
  await expect(pnl.getByRole('columnheader', { name: 'Other', exact: true })).toBeVisible();
  await expect(pnl.getByText('Other business expenses: $129.50')).toBeVisible();
  await expect(pnl.getByRole('row', { name: /^Total/ })).toContainText('-$129.50');
  await expectNoSidewaysScroll(page);

  // Edit and Delete are 44 px tap targets at phone width.
  for (const name of ['Edit Liability cover, $129.50', 'Delete Liability cover, $129.50']) {
    const box = await card.getByRole('button', { name }).boundingBox();
    expect(box?.height, name).toBeGreaterThanOrEqual(44);
    expect(box?.width, name).toBeGreaterThanOrEqual(44);
  }

  // Edit the amount.
  await card.getByRole('button', { name: 'Edit Liability cover, $129.50' }).click();
  const edit = card.getByRole('form', { name: 'Edit expense' });
  await expect(edit.getByLabel('Amount')).toHaveValue('129.50');
  await edit.getByLabel('Amount').fill('100');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(row).toContainText('$100.00');
  await expect(pnl.getByText('Other business expenses: $100.00')).toBeVisible();

  // Delete, after confirming.
  await card.getByRole('button', { name: 'Delete Liability cover, $100.00' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Delete this expense?');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(card.getByText(`No other expenses in ${year} yet.`)).toBeVisible();
  await expect(pnl.getByRole('columnheader', { name: 'Other', exact: true })).toHaveCount(0);
  const left = await chef.api('GET', `/api/costs/expenses?year=${year}`);
  expect(left.body).toEqual([]);
  await expectNoSidewaysScroll(page);
  expect(errors).toEqual([]);
});
