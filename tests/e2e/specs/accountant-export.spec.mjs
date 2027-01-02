// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import fs from 'node:fs';
import { test, expect, expectNoSidewaysScroll, localToday, watchErrors } from './fixtures.mjs';

/** Clicks the file's button on the Costs page and returns the download's name and text. */
async function download(page, card, name) {
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    card.getByRole('button', { name }).click(),
  ]);
  return { name: file.suggestedFilename(), text: fs.readFileSync(await file.path(), 'utf8') };
}

test("a chef downloads this year's income, expenses, mileage log and QuickBooks file for their accountant", async ({ page, chef }) => {
  const errors = watchErrors(page);
  // The server's "today" and "this year" in the browser's zone.
  const tz = await chef.api('PUT', '/api/settings', {
    timezone: 'America/Los_Angeles', mileage_rates: { [(await localToday(page)).slice(0, 4)]: 0.5 },
  });
  expect(tz.status, JSON.stringify(tz.body)).toBe(200);
  const today = await localToday(page);
  const year = today.slice(0, 4);
  const [y, m, d] = today.split('-');

  const client = await chef.api('POST', '/api/clients', { name: '=Okafor Household' });
  expect(client.status).toBe(201);
  const s = await chef.api('POST', '/api/sessions', {
    client_id: client.body.id, session_date: today, ingredient_cost: 40, miles_driven: 20,
  });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  const inv = await chef.api('POST', '/api/invoices', {
    client_id: client.body.id, session_id: s.body.id, status: 'sent',
    line_items: [{ description: 'Dinner', quantity: 1, unit_price: 300 }],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const paid = await chef.api('PUT', `/api/invoices/${inv.body.id}`, { status: 'paid' });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  const number = inv.body.invoice_number;
  const cents = (n) => Number(n).toFixed(2);
  const { subtotal, tax_amount: tax, total } = paid.body;
  expect(subtotal).toBe(300);

  await page.goto('/costs');
  const card = page.getByRole('region', { name: 'Export for your accountant' });
  await expect(card.getByLabel('Year')).toHaveValue(year);
  await expect(card.getByLabel('From')).toHaveValue('1');
  await expect(card.getByLabel('To')).toHaveValue('12');
  await expectNoSidewaysScroll(page);

  const income = await download(page, card, /^Income \(CSV\)/);
  expect(income.name).toBe(`income-${year}.csv`);
  expect(income.text).toBe(
    'Date Paid,Invoice Number,Client,Subtotal,Sales Tax,Total,Payment Method,Payment Note\r\n'
    + `"${today}","${number}","'=Okafor Household","${cents(subtotal)}","${cents(tax)}","${cents(total)}","Not recorded",""\r\n`,
  );
  await expect(card.getByRole('status')).toHaveText(`Downloaded income-${year}.csv`);

  const expenses = await download(page, card, /^Expenses \(CSV\)/);
  expect(expenses.name).toBe(`expenses-${year}.csv`);
  expect(expenses.text).toBe(
    'Date,Category,Description,Client,Invoice Number,Amount\r\n'
    + `"${today}","Ingredients","Ingredients for a session","'=Okafor Household","","40.00"\r\n`,
  );

  const mileage = await download(page, card, /^Mileage log \(CSV\)/);
  expect(mileage.name).toBe(`mileage-log-${year}.csv`);
  expect(mileage.text).toBe(
    'Date,Client,Miles,Rate Per Mile,Mileage Deduction\r\n'
    + `"${today}","'=Okafor Household","20","0.5","10.00"\r\n`,
  );

  // Only this month: the QuickBooks file, dates day/month/year.
  await card.getByLabel('From').selectOption(String(Number(m)));
  await card.getByLabel('To').selectOption(String(Number(m)));
  const qb = await download(page, card, /^QuickBooks bank upload \(CSV\)/);
  expect(qb.name).toBe(`quickbooks-bank-upload-${year}-${m}.csv`);
  const lines = qb.text.split('\r\n');
  expect(lines[0]).toBe('Date,Description,Amount');
  expect(lines).toContain(`"${d}/${m}/${y}","Payment for invoice ${number}, =Okafor Household","${cents(total)}"`);
  expect(lines).toContain(`"${d}/${m}/${y}","Ingredients for a session, =Okafor Household","-40.00"`);

  // A range that ends before it starts can't be downloaded.
  if (Number(m) > 1) {
    await card.getByLabel('To').selectOption('1');
    await expect(card.getByRole('alert')).toHaveText('The first month must not be after the last');
    await expect(card.getByRole('button', { name: /^Income \(CSV\)/ })).toBeDisabled();
  }
  await expectNoSidewaysScroll(page);
  expect(errors).toEqual([]);
});
