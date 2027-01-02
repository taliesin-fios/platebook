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
  const editButton = page.getByRole('button', { name: 'Edit payment' });
  await expect(editButton).toBeVisible();
  expect((await editButton.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await editButton.click();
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

test('an invoice marked paid without a date says it is not counted and takes one', async ({ page, chef }) => {
  const errors = watchErrors(page);
  // No time zone in Settings: the paid date is UTC's, as on the server.
  const utcToday = new Date().toISOString().slice(0, 10);
  const inv = await chef.api('POST', '/api/invoices', {
    status: 'paid', client_name: 'Sam Lee', issue_date: utcToday,
    line_items: [{ description: 'Dinner party', quantity: 1, unit_price: 180 }],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const id = inv.body.id;
  // Invoices created as paid before payment dates were recorded have none:
  // the server now always sets one, so the reads are shown as such an invoice.
  const undated = (row) => ({ ...row, paid_at: null, payment_method: null });
  await page.route('**/api/invoices**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' || (path !== '/api/invoices' && path !== `/api/invoices/${id}`)) {
      return route.fallback();
    }
    const response = await route.fetch();
    const body = await response.json();
    const json = Array.isArray(body) ? body.map((r) => (r.id === id ? undated(r) : r)) : undated(body);
    return route.fulfill({ response, json });
  });

  await page.goto('/invoices');
  await expect(page.getByText('date not recorded')).toBeVisible();

  await page.goto(`/invoices/${id}`);
  await expect(page.getByText('Paid, date not recorded — not counted in Profit & Loss')).toBeVisible();
  const add = page.getByRole('button', { name: 'Add payment date' });
  // 44 px tap target at phone width.
  await expect(add).toBeVisible();
  const box = await add.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  await expectNoSidewaysScroll(page);
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Add payment date' });
  await expect(dialog.getByLabel('Date paid')).toHaveValue(utcToday);
  await expect(dialog.getByLabel('Date paid')).toHaveAttribute('max', utcToday);
  await dialog.getByRole('button', { name: 'Save payment' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`✓ Paid ${longDay(utcToday)}`)).toBeVisible();
  expect(errors).toEqual([]);
});
