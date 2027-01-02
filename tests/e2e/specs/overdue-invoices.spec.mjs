// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

// The clipboard, stood in for so the copied text can be read back, or made
// to refuse (as a browser without clipboard access does).
const stubClipboard = () => {
  window.__copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text) => {
        if (window.__clipboardFails) throw new Error('clipboard denied');
        window.__copied.push(text);
      },
    },
  });
};

test('the dashboard\'s overdue alert opens the overdue invoices, and a reminder is copied, not sent', async ({ page, chef }) => {
  const errors = watchErrors(page);
  // The server's "today" in the browser's zone.
  const tz = await chef.api('PUT', '/api/settings', { timezone: 'America/Los_Angeles' });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const today = await localToday(page);
  const fiveDaysAgo = await localToday(page, -5);
  await page.addInitScript(stubClipboard);

  const client = await chef.api('POST', '/api/clients', { name: 'Maria Okoro', email: 'maria@example.test' });
  const invoice = async (status, due, price) => {
    const res = await chef.api('POST', '/api/invoices', {
      client_id: client.body.id, status, due_date: due,
      line_items: [{ description: 'Weekly meal prep', quantity: 1, unit_price: price }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const late = await invoice('sent', fiveDaysAgo, 240);
  await invoice('sent', today, 100);
  await invoice('draft', fiveDaysAgo, 50);
  const lateNumber = late.invoice_number || `INV-${late.id}`;

  await page.goto('/');
  await page.getByRole('button', { name: /1 overdue invoice\b/ }).click();
  await expect(page).toHaveURL(/\/invoices\?status=overdue$/);
  await expect(page.getByRole('button', { name: 'Overdue', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('5 days overdue')).toBeVisible();
  // Only the sent invoice past its due date: not the one due today, not the draft.
  await expect(page.getByText('$240.00')).toBeVisible();
  await expect(page.getByText('$100.00')).toHaveCount(0);
  await expect(page.getByText('$50.00')).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  // Copy reminder: on the clipboard with the client's first name, the number,
  // amount, due date and the client's invoice link. The row doesn't open.
  await page.getByRole('button', { name: `Copy reminder for ${lateNumber}`, exact: true }).click();
  await expect(page.getByTestId('toast')).toContainText('Reminder copied');
  await expect(page).toHaveURL(/\/invoices\?status=overdue$/);
  const copied = await page.evaluate(() => window.__copied);
  expect(copied).toHaveLength(1);
  expect(copied[0]).toMatch(/^Hi Maria,/);
  expect(copied[0]).toContain(`invoice ${lateNumber} for $240.00 was due on`);
  expect(copied[0]).toContain(`/invoice/${late.id}?token=`);
  // Nothing went out: the invoice wasn't emailed.
  expect((await chef.api('GET', `/api/invoices/${late.id}`)).body.emailed_at).toBeNull();

  // Without clipboard access the text is shown to select instead.
  await page.evaluate(() => { window.__clipboardFails = true; });
  await page.getByRole('button', { name: `Copy reminder for ${lateNumber}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Copy this reminder' });
  await expect(dialog).toBeVisible();
  const text = dialog.getByRole('textbox', { name: 'Reminder text' });
  await expect(text).toBeFocused();
  await expect(text).toHaveValue(/^Hi Maria,/);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);

  // The invoice itself offers the same reminder.
  await page.getByText('Maria Okoro').click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${late.id}$`));
  await expect(page.getByText('5 days overdue')).toBeVisible();

  // The Costs page's overdue link opens the same list; All shows everything.
  await page.goto('/costs');
  await page.getByRole('button', { name: 'View overdue invoices' }).click();
  await expect(page).toHaveURL(/\/invoices\?status=overdue$/);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page).toHaveURL(/\/invoices$/);
  await expect(page.getByText('$100.00')).toBeVisible();
  await expect(page.getByText('$50.00')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a list that fails to load says so on any tab, never "No overdue invoices"', async ({ page, chef }) => {
  const client = await chef.api('POST', '/api/clients', { name: 'Okoro Household' });
  const res = await chef.api('POST', '/api/invoices', {
    client_id: client.body.id, status: 'draft',
    line_items: [{ description: 'Dinner party', quantity: 1, unit_price: 80 }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);

  // The invoice list's request fails (as it does offline); every other call goes through.
  let failing = true;
  const failed = [];
  await page.route(url => url.pathname === '/api/invoices', (route) => {
    if (!failing) return route.fallback();
    failed.push(new URL(route.request().url()).search);
    return route.abort('internetdisconnected');
  });

  await page.goto('/invoices?status=overdue');
  await expect.poll(() => failed).toEqual(['?status=overdue']);
  const error = page.getByRole('alert').filter({ hasText: "Couldn't load invoices. Check your connection and try again." });
  await expect(error).toBeVisible();
  await expect(page.getByText('No overdue invoices')).toHaveCount(0);
  await expect(page.getByText('✅')).toHaveCount(0);

  // The tab change renders as a transition: wait until the All request
  // itself has failed, so the Overdue tab's error isn't what's checked.
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => failed).toEqual(['?status=overdue', '']);
  await expect(error).toBeVisible();
  await expect(page.getByText('No invoices yet')).toHaveCount(0);

  // Try again, once the connection is back, loads the list.
  failing = false;
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(error).toHaveCount(0);
  await expect(page.getByText('Okoro Household')).toBeVisible();
  await expect(page.getByText('$80.00')).toBeVisible();
  await page.getByRole('button', { name: 'Overdue', exact: true }).click();
  await expect(page.getByText('No overdue invoices')).toBeVisible();
});
