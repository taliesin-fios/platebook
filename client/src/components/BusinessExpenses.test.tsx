// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExpenseEditor, ExpenseRow } from './BusinessExpenses';
import { emptyExpenseForm } from '../utils/businessExpenses';
import type { BusinessExpense, ClientListItem } from '../types';

const expense = (over: Partial<BusinessExpense> = {}): BusinessExpense => ({
  id: 1, expense_date: '2026-03-10', category: 'equipment', description: 'Stand mixer', amount_cents: 34999,
  client_id: null, client_name: null, counted: true,
  created_at: '2026-03-10 12:00:00', updated_at: '2026-03-10 12:00:00', ...over,
});

describe('ExpenseRow', () => {
  it('shows the description, category, date and amount, with labelled actions', () => {
    const html = renderToStaticMarkup(<ExpenseRow expense={expense()} onEdit={() => {}} onDelete={() => {}} />);
    expect(html).toContain('Stand mixer');
    expect(html).toContain('Mar 10 · Equipment');
    expect(html).toContain('$349.99');
    expect(html).toContain('aria-label="Edit Stand mixer, $349.99"');
    expect(html).toContain('aria-label="Delete Stand mixer, $349.99"');
    expect(html).not.toContain('counts from its date');
  });

  it('names the category when there is no description, the client, and a date still to come', () => {
    const html = renderToStaticMarkup(<ExpenseRow
      expense={expense({ description: '', category: 'permits_licenses', client_name: 'Bo', counted: false })}
      onEdit={() => {}} onDelete={() => {}} />);
    expect(html).toContain('Permits &amp; licenses</div>');
    expect(html).toContain(' · Bo');
    expect(html).toContain('counts from its date');
  });
});

describe('ExpenseEditor', () => {
  const clients = [{ id: 3, name: 'Bo Chen' }] as ClientListItem[];

  it('labels every field and lists the categories and clients', () => {
    const html = renderToStaticMarkup(<ExpenseEditor initial={emptyExpenseForm('2026-03-10')} clients={clients}
      submitLabel="Add expense" onSave={async () => {}} onCancel={() => {}} />);
    for (const name of ['Date paid', 'Amount', 'Category', 'Description', 'Client']) {
      expect(html).toMatch(new RegExp(`<label for="[^"]+-[a-z_]+" [^>]*>${name}`));
    }
    expect(html).toContain('inputMode="decimal"');
    expect(html).toContain('value="2026-03-10"');
    expect(html).toContain('<option value="vehicle">Vehicle (other than mileage)</option>');
    expect(html).toContain('<option value="3">Bo Chen</option>');
    expect(html).toContain('aria-label="Add an expense"');
  });

  it('leaves out the client picker when there are no clients', () => {
    const html = renderToStaticMarkup(<ExpenseEditor initial={emptyExpenseForm('2026-03-10')} clients={[]}
      submitLabel="Save changes" onSave={async () => {}} onCancel={() => {}} />);
    expect(html).not.toContain('No client');
    expect(html).toContain('aria-label="Edit expense"');
  });
});
