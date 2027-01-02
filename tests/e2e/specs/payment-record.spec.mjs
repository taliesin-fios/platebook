// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

/** "Dec 30, 2026" for a YYYY-MM-DD day, as the app writes it. */
const longDay = (day) => new Date(`${day}T12:00:00Z`)
  .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

test('marking an invoice paid records the day the money came in and how, and it can be corrected', async ({ page, chef }) => {
  const errors = watchErrors(page);
  // The server's "today" in the browser's zone.
  const tz = await chef.api('PUT', '/api/settings', { timezone: 'America/Los_Angeles' });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const today = await localToday(page);
  const received = await localToday(page, -3);
  const inv = await chef.api('POST', '/api/invoices', {
    status: 'sent', client_name: 'Maria Okoro', issue_date: await localToday(page, -10),
    line_items: [{ description: 'Weekly meal prep', quantity: 1, unit_price: 240 }],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const id = inv.body.id;

  await page.goto(`/invoices/${id}`);
  await page.getByRole('button', { name: '✅ Paid' }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark as paid?' });
  const date = dialog.getByLabel('Date paid');
  await expect(date).toHaveValue(today);
  await expect(date).toBeFocused();
  await expect(dialog.getByLabel('Method')).toHaveValue('');
  await expectNoSidewaysScroll(page);

  // A day that hasn't come yet is refused at the field; nothing is saved.
  await date.fill(await localToday(page, 1));
  await dialog.getByRole('button', { name: 'Mark as Paid' }).click();
  await expect(dialog.getByRole('alert')).toHaveText("The paid date can't be in the future");
  await expect(date).toBeFocused();
  await expect(date).toHaveAttribute('aria-invalid', 'true');
  expect((await chef.api('GET', `/api/invoices/${id}`)).body.status).toBe('sent');

  // The check came in three days ago.
  await date.fill(received);
  await dialog.getByLabel('Method').selectOption({ label: 'Check' });
  await dialog.getByLabel('Note').fill('#1042');
  await dialog.getByRole('button', { name: 'Mark as Paid' }).click();
  await expect(dialog).toHaveCount(0);
  const paid = (await chef.api('GET', `/api/invoices/${id}`)).body;
  expect(paid.status).toBe('paid');
  expect(paid.payment_method).toBe('check');
  expect(paid.payment_note).toBe('#1042');
  await expect(page.getByText(`✓ Paid ${longDay(received)} · Check`)).toBeVisible();
  await expect(page.getByText('#1042')).toBeVisible();

  // The list says when and how.
  await page.goto('/invoices');
  await expect(page.getByText(`✓ Paid ${longDay(received)} · Check`)).toBeVisible();
  await expectNoSidewaysScroll(page);

  // It was cash, the day before: corrected on the invoice.
  await page.goto(`/invoices/${id}`);
  await page.getByRole('button', { name: 'Edit payment' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit payment' });
  await expect(edit.getByLabel('Date paid')).toHaveValue(received);
  await expect(edit.getByLabel('Method')).toHaveValue('check');
  await expect(edit.getByLabel('Note')).toHaveValue('#1042');
  const dayBefore = await localToday(page, -4);
  await edit.getByLabel('Date paid').fill(dayBefore);
  await edit.getByLabel('Method').selectOption({ label: 'Cash' });
  await edit.getByLabel('Note').fill('');
  await edit.getByRole('button', { name: 'Save payment' }).click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByText(`✓ Paid ${longDay(dayBefore)} · Cash`)).toBeVisible();
  const fixed = (await chef.api('GET', `/api/invoices/${id}`)).body;
  expect(fixed.payment_method).toBe('cash');
  expect(fixed.payment_note).toBeNull();
  expect(errors).toEqual([]);
});
