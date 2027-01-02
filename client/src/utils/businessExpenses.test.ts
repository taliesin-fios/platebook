// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import type { BusinessExpense } from '../types';
import {
  EXPENSE_CATEGORIES, amountCents, categoryLabel, emptyExpenseForm, expenseBody, expenseFormError,
  formFromExpense, totalCents,
} from './businessExpenses';

const saved: BusinessExpense = {
  id: 4, expense_date: '2026-03-10', category: 'insurance', description: 'Liability cover',
  amount_cents: 12950, client_id: 7, client_name: 'Bo', counted: true,
  created_at: '2026-03-10 12:00:00', updated_at: '2026-03-10 12:00:00',
};

describe('business expense categories', () => {
  it('lists the eight server keys once each, with labels', () => {
    expect(EXPENSE_CATEGORIES.map(c => c.key)).toEqual([
      'equipment', 'supplies', 'permits_licenses', 'insurance', 'marketing', 'software', 'vehicle', 'other',
    ]);
    expect(categoryLabel('vehicle')).toBe('Vehicle (other than mileage)');
    expect(categoryLabel('permits_licenses')).toBe('Permits & licenses');
  });
});

describe('amountCents', () => {
  it('reads plain dollar amounts to the cent, rounding halves up like the server', () => {
    expect(amountCents('45.99')).toBe(4599);
    expect(amountCents(' $1,250 ')).toBe(125000);
    expect(amountCents('.5')).toBe(50);
    expect(amountCents('0.005')).toBe(1);
    expect(amountCents('10.')).toBe(1000);
  });

  it('refuses anything else', () => {
    for (const bad of ['', 'abc', '-5', '1e3', '12 dollars', '1.2.3']) expect(amountCents(bad), bad).toBeNull();
  });
});

describe('expenseFormError', () => {
  const form = { ...emptyExpenseForm('2026-03-10'), amount: '20' };

  it('passes a complete form', () => {
    expect(expenseFormError(form)).toBeNull();
  });

  it('names the field to fix', () => {
    expect(expenseFormError({ ...form, expense_date: '' })?.field).toBe('expense_date');
    expect(expenseFormError({ ...form, expense_date: '1999-12-31' })?.field).toBe('expense_date');
    expect(expenseFormError({ ...form, amount: '' })?.message).toBe('Enter the amount');
    expect(expenseFormError({ ...form, amount: 'lots' })?.field).toBe('amount');
    expect(expenseFormError({ ...form, amount: '0' })?.message).toBe('Enter an amount of at least $0.01');
    expect(expenseFormError({ ...form, amount: '1000000.01' })?.field).toBe('amount');
    expect(expenseFormError({ ...form, amount: '1000000' })).toBeNull();
    expect(expenseFormError({ ...form, description: 'x'.repeat(201) })?.field).toBe('description');
  });
});

describe('expense form and body', () => {
  it('fills the form from a saved expense and sends dollars to the cent', () => {
    const f = formFromExpense(saved);
    expect(f).toEqual({
      expense_date: '2026-03-10', category: 'insurance', description: 'Liability cover', amount: '129.50', client_id: '7',
    });
    expect(expenseBody({ ...f, description: '  Liability cover  ', amount: '$1,029.5' })).toEqual({
      expense_date: '2026-03-10', category: 'insurance', description: 'Liability cover', amount: '1029.50', client_id: 7,
    });
    expect(expenseBody({ ...f, client_id: '' }).client_id).toBeNull();
  });

  it('totals amounts in whole cents', () => {
    expect(totalCents([{ amount_cents: 10 }, { amount_cents: 20 }, { amount_cents: 12950 }])).toBe(12980);
    expect(totalCents([])).toBe(0);
  });
});
