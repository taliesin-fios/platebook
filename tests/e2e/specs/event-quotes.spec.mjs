// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

test('an event is quoted by the guest, saved, downloaded as a PDF and made into an invoice draft', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const client = (await chef.api('POST', '/api/clients', { name: 'Avery Host', email: 'avery@example.test' })).body;
  await chef.api('POST', '/api/recipes', { name: 'Seared scallops' });

  // Reached from the cost tracker.
  await page.goto('/costs');
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: 'Event quotes' }).click();
  await expect(page).toHaveURL(/\/quotes$/);
  await expect(page.getByText('No quotes yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Quote an event' }).click();
  await expect(page).toHaveURL(/\/quotes\/new$/);
  await expect(page.getByRole('heading', { name: 'New event quote' })).toBeVisible();

  // The hourly rate starts from the cake calculator's ($25 until saved).
  await expect(page.getByLabel('Hourly rate')).toHaveValue('25');
  await expect(page.getByTestId('quote-per-guest')).toHaveText('—');

  await page.getByLabel('Client', { exact: true }).selectOption(String(client.id));
  await page.getByLabel('Event', { exact: true }).fill('Anniversary dinner');
  await page.getByLabel('Guests', { exact: true }).fill('10');
  await page.getByLabel('Starter food cost per guest').fill('5');
  await page.getByLabel('Main food cost per guest').fill('12');
  await page.getByLabel('Dessert food cost per guest').fill('3');
  await page.getByLabel('Add a dish to Main').selectOption({ label: 'Seared scallops' });
  await expect(page.getByRole('list', { name: 'Main dishes' })).toContainText('Seared scallops');
  await page.getByLabel('Hours', { exact: true }).fill('5');
  await page.getByRole('button', { name: '+ Add an extra' }).click();
  await page.getByLabel('Extra 1 description').fill('Rentals');
  await page.getByLabel('Rentals amount').fill('40');
  await page.getByLabel('Service fee / gratuity').fill('20');
  await page.getByLabel('Sales tax').fill('10');
  await page.getByLabel('Deposit percent').fill('25');

  // Food $200 + 5 h × $25 = $325 ÷ 10 guests ÷ 0.7 = $46.43, up to $50 a guest.
  // Menu $500 + 20% service $100 + rentals $40 = $640, + 10% tax = $704; 25% deposit.
  await expect(page.getByTestId('quote-per-guest')).toHaveText('$50.00');
  await expect(page.getByTestId('quote-total')).toHaveText('$704.00');
  await expect(page.getByTestId('quote-deposit')).toHaveText('$176.00');
  await expect(page.getByText('Break-even: $32.50 a guest')).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Unreadable input is marked, with no price until it's fixed.
  const guests = page.getByLabel('Guests', { exact: true });
  await guests.fill('ten');
  await expect(guests).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('quote-per-guest')).toHaveText('—');
  await expect(page.getByRole('button', { name: 'Make invoice draft' })).toBeDisabled();
  await guests.fill('10');
  await expect(page.getByTestId('quote-total')).toHaveText('$704.00');

  await page.getByRole('button', { name: 'Save quote' }).click();
  await page.waitForURL(/\/quotes\/\d+$/);
  await expect(page.getByRole('button', { name: 'Saved' })).toBeDisabled();
  const quoteId = Number(new URL(page.url()).pathname.split('/').pop());
  const saved = (await chef.api('GET', `/api/quotes/${quoteId}`)).body;
  expect(saved.client_id).toBe(client.id);
  expect(saved.pricing.total_cents).toBe(70400);
  expect(saved.recipes.map((r) => r.name)).toEqual(['Seared scallops']);

  // The client's PDF downloads.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download PDF to print or send' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('quote-anniversary-dinner.pdf');

  // One tap makes the invoice draft with the quote's lines and total.
  await page.getByRole('button', { name: 'Make invoice draft' }).click();
  await page.waitForURL(/\/invoices\/\d+$/);
  const invoiceId = Number(new URL(page.url()).pathname.split('/').pop());
  const inv = (await chef.api('GET', `/api/invoices/${invoiceId}`)).body;
  expect(inv.status).toBe('draft');
  expect(inv.client_name).toBe('Avery Host');
  expect(inv.line_items.map((li) => [li.description, li.quantity, li.amount])).toEqual([
    ['Anniversary dinner: 3-course menu, per guest', 10, 500],
    ['Service fee (20%)', 1, 100],
    ['Rentals', 1, 40],
  ]);
  expect(inv.tax_rate).toBe(10);
  expect(inv.total).toBe(704);
  expect(inv.materials_cost).toBe(240); // food and rentals, not the chef's time

  // Back on the quote, it opens that invoice instead of making another.
  await page.goto(`/quotes/${quoteId}`);
  await expect(page.getByRole('button', { name: `Open invoice ${inv.invoice_number}` })).toBeVisible();
  await page.goto('/quotes');
  await expect(page.getByRole('link', { name: /Anniversary dinner/ })).toContainText('$704.00');
  await expect(page.getByRole('link', { name: /Anniversary dinner/ })).toContainText('Invoiced');
  await expectNoSidewaysScroll(page);
  expect(errors).toEqual([]);
});

test('a client\u2019s page starts a quote for them', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const client = (await chef.api('POST', '/api/clients', { name: 'Robin Guest' })).body;
  await page.goto(`/clients/${client.id}`);
  await page.getByRole('button', { name: /Invoices/ }).click();
  await page.getByRole('button', { name: '+ Quote an event for Robin Guest' }).click();
  await expect(page).toHaveURL(new RegExp(`/quotes/new\\?client_id=${client.id}$`));
  await expect(page.getByLabel('Client', { exact: true })).toHaveValue(String(client.id));
  expect(errors).toEqual([]);
});
