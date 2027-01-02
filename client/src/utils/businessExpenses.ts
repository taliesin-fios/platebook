// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { BusinessExpense, BusinessExpenseCategory } from '../types';
import { toCents } from './money';

/**
 * The categories of other business expenses, in the order the form lists
 * them, with the names the page and the accountant export use
 * (`BusinessExpenseCategory::label` in server-rs/src/routes/expenses.rs).
 * They are the app's own groups, not a tax form's lines.
 */
export const EXPENSE_CATEGORIES: ReadonlyArray<{ key: BusinessExpenseCategory; label: string }> = [
  { key: 'equipment', label: 'Equipment' },
  { key: 'supplies', label: 'Supplies' },
  { key: 'permits_licenses', label: 'Permits & licenses' },
  { key: 'insurance', label: 'Insurance' },
  { key: 'marketing', label: 'Marketing' },
  { key: 'software', label: 'Software' },
  { key: 'vehicle', label: 'Vehicle (other than mileage)' },
  { key: 'other', label: 'Other' },
];

export const categoryLabel = (key: string): string =>
  EXPENSE_CATEGORIES.find(c => c.key === key)?.label ?? key;

/** Same limits as the server (`MAX_AMOUNT`, `MAX_DESCRIPTION_LEN`). */
export const MAX_EXPENSE_DOLLARS = 1_000_000;
export const MAX_DESCRIPTION_LEN = 200;

/** The add / edit form, as its inputs hold it. */
export interface ExpenseForm {
  expense_date: string;
  category: BusinessExpenseCategory;
  description: string;
  /** Dollars, as typed. */
  amount: string;
  /** A client id, or '' for none. */
  client_id: string;
}

export const emptyExpenseForm = (today: string): ExpenseForm => ({
  expense_date: today,
  category: 'supplies',
  description: '',
  amount: '',
  client_id: '',
});

/** The form filled from a saved expense, for editing. */
export const formFromExpense = (e: BusinessExpense): ExpenseForm => ({
  expense_date: e.expense_date,
  category: e.category,
  description: e.description,
  amount: (e.amount_cents / 100).toFixed(2),
  client_id: e.client_id === null ? '' : String(e.client_id),
});

const PLAIN_AMOUNT = /^\s*\$?\s*(\d+(\.\d*)?|\.\d+)\s*$/;

/** The amount typed, in cents, or null when it isn't a plain dollar amount. */
export function amountCents(typed: string): number | null {
  const m = PLAIN_AMOUNT.exec(typed.replace(/,/g, ''));
  return m ? toCents(m[1]) : null;
}

/** Why the form can't be saved yet, for the field it names; null when it can. */
export function expenseFormError(f: ExpenseForm): { field: keyof ExpenseForm; message: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.expense_date)) return { field: 'expense_date', message: 'Enter the date you paid it' };
  const year = Number(f.expense_date.slice(0, 4));
  if (year < 2000 || year > 2100) return { field: 'expense_date', message: 'Enter a date from 2000 to 2100' };
  if (f.description.trim().length > MAX_DESCRIPTION_LEN) {
    return { field: 'description', message: `Keep the description to ${MAX_DESCRIPTION_LEN} characters` };
  }
  if (f.amount.trim() === '') return { field: 'amount', message: 'Enter the amount' };
  const cents = amountCents(f.amount);
  if (cents === null) return { field: 'amount', message: 'Enter the amount in dollars, like 45.99' };
  if (cents < 1) return { field: 'amount', message: 'Enter an amount of at least $0.01' };
  if (cents > MAX_EXPENSE_DOLLARS * 100) return { field: 'amount', message: 'Enter an amount up to $1,000,000' };
  return null;
}

/** The request body for POST / PUT /api/costs/expenses (amount in dollars, to the cent). */
export function expenseBody(f: ExpenseForm) {
  const cents = amountCents(f.amount) ?? 0;
  return {
    expense_date: f.expense_date,
    category: f.category,
    description: f.description.trim(),
    amount: (cents / 100).toFixed(2),
    client_id: f.client_id === '' ? null : Number(f.client_id),
  };
}

/** The sum of the expenses' amounts, in cents. */
export const totalCents = (rows: ReadonlyArray<Pick<BusinessExpense, 'amount_cents'>>): number =>
  rows.reduce((sum, r) => sum + r.amount_cents, 0);
