// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import fs from 'node:fs';
import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

const EVENING_LA = new Date('2026-12-12T04:30:00Z'); // Dec 11, 8:30 pm in Los Angeles
const TODAY_LA = '2026-12-11';
const YESTERDAY_LA = '2026-12-10';

async function sessionToInvoice(chef) {
  const client = await chef.api('POST', '/api/clients', { name: 'Okoro Household', email: 'okoro@example.test' });
  const session = await chef.api('POST', '/api/sessions', {
    client_id: client.body.id, session_date: '2026-12-09', service_fee: 240, ingredient_cost: 60,
  });
  expect(session.status, JSON.stringify(session.body)).toBe(201);
  return session.body;
}

test('an invoice made from a session is due, then overdue, by the chef\'s date', async ({ page, chef }) => {
  const errors = watchErrors(page);
  await page.clock.install({ time: EVENING_LA });
  const session = await sessionToInvoice(chef);

  await page.goto(`/invoices/new?session_id=${session.id}`);
  await page.waitForURL(/\/invoices\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  await expect(page.getByLabel('Client Name')).toHaveValue('Okoro Household');
  await expect(page.getByRole('button', { name: 'Draft' })).toHaveAttribute('aria-pressed', 'true');
  await expectNoSidewaysScroll(page);

  // Due today (the chef's today, while UTC is already tomorrow): not overdue.
  await page.getByLabel('Due Date').fill(TODAY_LA);
  await page.getByRole('button', { name: /Save/ }).click();
  await expect.poll(async () => (await chef.api('GET', `/api/invoices/${id}`)).body.due_date).toBe(TODAY_LA);
  await page.getByRole('button', { name: 'Sent' }).click();
  await page.getByRole('button', { name: /Save/ }).click();
  await expect.poll(async () => (await chef.api('GET', `/api/invoices/${id}`)).body.status).toBe('sent');
  await page.goto('/invoices');
  await expect(page.getByText('Okoro Household').first()).toBeVisible();
  await expect(page.locator('.card').getByText('Overdue', { exact: true })).toHaveCount(0);

  // Due yesterday: overdue. Sending just the date changes only the date.
  const before = (await chef.api('GET', `/api/invoices/${id}`)).body;
  const put = await chef.api('PUT', `/api/invoices/${id}`, { due_date: YESTERDAY_LA });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  expect(put.body.due_date).toBe(YESTERDAY_LA);
  expect(put.body.client_name).toBe('Okoro Household');
  expect(put.body.total).toBe(before.total);
  expect(put.body.line_items).toEqual(before.line_items);
  await page.reload();
  await expect(page.locator('.card').getByText('Overdue', { exact: true }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('an invoice downloads as a PDF, fails to email visibly with no mail set up, and locks once paid', async ({ page, chef }) => {
  const session = await sessionToInvoice(chef);
  await page.goto(`/invoices/new?session_id=${session.id}`);
  await page.waitForURL(/\/invoices\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download as PDF' }).click(),
  ]);
  const file = await download.path();
  const bytes = fs.readFileSync(file);
  expect(bytes.subarray(0, 4).toString()).toBe('%PDF');
  expect(bytes.length).toBeGreaterThan(1000);

  // No mail transport on this server: the send must fail where the chef sees
  // it, and the invoice must not be recorded as emailed.
  await page.getByRole('button', { name: /Email/ }).click();
  await expect(page.getByText(/not sent|couldn.t|could not|isn.t set up|not configured/i).first()).toBeVisible();
  const afterEmail = (await chef.api('GET', `/api/invoices/${id}`)).body;
  expect(afterEmail.emailed_at ?? null).toBeNull();

  await page.getByRole('button', { name: /Paid/ }).last().click();
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await expect.poll(async () => (await chef.api('GET', `/api/invoices/${id}`)).body.status).toBe('paid');
  await page.reload();
  await expect(page.getByLabel('Client Name')).toBeDisabled();
  await expect(page.getByRole('button', { name: /Email/ })).toHaveCount(0);
});

test('the client\'s invoice link shows the invoice without signing in', async ({ page, chef, browser }) => {
  const session = await sessionToInvoice(chef);
  const inv = await chef.api('POST', `/api/invoices/from-session/${session.id}`, {});
  expect(inv.status, JSON.stringify(inv.body)).toBeLessThan(300);
  const link = await chef.api('GET', `/api/invoices/${inv.body.id}/client-link`);
  expect(link.status, JSON.stringify(link.body)).toBe(200);
  const url = link.body.url || link.body.link;
  expect(url).toBeTruthy();

  const visitor = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const vp = await visitor.newPage();
  await vp.goto(new URL(new URL(url).pathname + new URL(url).search, process.env.E2E_BASE_URL).toString());
  await expect(vp.getByText('Okoro Household').first()).toBeVisible();
  await expect(vp.getByText(/240/).first()).toBeVisible();
  await visitor.close();
  expect(page).toBeTruthy();
});

test('the client\'s invoice link shows a discount as -$20.00', async ({ chef, browser }) => {
  // A cake invoice draft from the calculator: cakes, then a negative Discount line.
  const inv = await chef.api('POST', '/api/invoices', {
    status: 'draft',
    line_items: [
      { description: 'Custom cake: 8 in round, serves 20', quantity: 2, unit_price: 60, sort_order: 0 },
      { description: 'Discount', quantity: 1, unit_price: -20, sort_order: 1 },
    ],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBeLessThan(300);
  const link = await chef.api('GET', `/api/invoices/${inv.body.id}/client-link`);
  expect(link.status, JSON.stringify(link.body)).toBe(200);
  const url = link.body.url || link.body.link;

  const visitor = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const vp = await visitor.newPage();
  await vp.goto(new URL(new URL(url).pathname + new URL(url).search, process.env.E2E_BASE_URL).toString());
  await expect(vp.getByText('Discount')).toBeVisible();
  await expect(vp.getByText('-$20.00').first()).toBeVisible();
  await expect(vp.getByText('$-20.00')).toHaveCount(0);
  await expect(vp.getByText('$100.00').first()).toBeVisible();
  await visitor.close();
});

test('the invoice screen shows the same cents the saved invoice has', async ({ page, chef }) => {
  // $2.00 at 7.25% is 14.5¢ of tax: the server rounds it up to 15¢. The screen
  // used to add floats and show $0.14 tax (and $1.00 + $0.10 = $1.09 elsewhere).
  const created = await chef.api('POST', '/api/invoices', {
    client_name: 'Adeyemi Household',
    tax_rate: 7.25,
    line_items: [{ description: 'Dinner for two', quantity: 1, unit_price: 2, amount: 2 }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const saved = (await chef.api('GET', `/api/invoices/${created.body.id}`)).body;
  expect(Number(saved.tax_amount)).toBe(0.15);
  expect(Number(saved.total)).toBe(2.15);

  await page.goto(`/invoices/${created.body.id}`);
  await expect(page.getByLabel('Client Name')).toHaveValue('Adeyemi Household');
  await expect(page.getByText('$0.15', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('$2.15', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('$0.14', { exact: true })).toHaveCount(0);
});
