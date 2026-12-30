// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The accountant export (GET /api/costs/accountant/{file}): one CSV per file
 * for a year or a run of its months. See server-rs/src/routes/accountant.rs.
 */

export type AccountantFile = 'income' | 'expenses' | 'mileage' | 'quickbooks';

export interface ExportPeriod {
  year: number;
  /** 1–12, at most `toMonth`. */
  fromMonth: number;
  /** 1–12. */
  toMonth: number;
}

export const ACCOUNTANT_FILES: { file: AccountantFile; label: string; detail: string }[] = [
  { file: 'income', label: 'Income', detail: 'One row per paid invoice: subtotal, sales tax, total' },
  { file: 'expenses', label: 'Expenses', detail: 'Ingredient costs of sessions and materials of cake orders' },
  { file: 'mileage', label: 'Mileage log', detail: "Miles per session at the year's rate" },
  { file: 'quickbooks', label: 'QuickBooks bank upload', detail: 'Date, Description, Amount: income in, expenses out' },
];

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Why the months can't be exported, or null. */
export function monthRangeError(p: ExportPeriod): string | null {
  return p.fromMonth > p.toMonth ? 'The first month must not be after the last' : null;
}

export function accountantExportUrl(file: AccountantFile, p: ExportPeriod): string {
  const params = new URLSearchParams({ year: String(p.year) });
  if (p.fromMonth !== 1) params.set('from_month', String(p.fromMonth));
  if (p.toMonth !== 12) params.set('to_month', String(p.toMonth));
  return `/api/costs/accountant/${file}?${params.toString()}`;
}

const STEMS: Record<AccountantFile, string> = {
  income: 'income',
  expenses: 'expenses',
  mileage: 'mileage-log',
  quickbooks: 'quickbooks-bank-upload',
};

const mm = (m: number) => String(m).padStart(2, '0');

/** The file name the server gives the download (`income-2025-01-to-03.csv`). */
export function accountantExportFilename(file: AccountantFile, p: ExportPeriod): string {
  const stem = STEMS[file];
  if (p.fromMonth === 1 && p.toMonth === 12) return `${stem}-${p.year}.csv`;
  if (p.fromMonth === p.toMonth) return `${stem}-${p.year}-${mm(p.fromMonth)}.csv`;
  return `${stem}-${p.year}-${mm(p.fromMonth)}-to-${mm(p.toMonth)}.csv`;
}

/** This year and the nine before it, newest first. */
export function exportYears(thisYear: number): number[] {
  return Array.from({ length: 10 }, (_, i) => thisYear - i).filter(y => y >= 2000);
}
