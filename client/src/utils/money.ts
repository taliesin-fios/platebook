// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { parseNum } from './numbers';

/**
 * Money on the invoice screen, computed the way the server stores it
 * (server-rs/src/money.rs and `line_amount` / `body_totals` in
 * routes/invoices.rs), so what the chef sees while editing is what the saved
 * invoice and its PDF say:
 *
 * - a value is first taken to 6 decimal places (`js::decimal`),
 * - each line is rounded to whole cents, half a cent up (`js_round`),
 * - the subtotal is the sum of those cents,
 * - tax is subtotal × rate ÷ 100, rounded to cents the same way,
 * - the total is subtotal + tax.
 *
 * All of it is integer arithmetic: float sums like 1.00 + 0.095 drifted by a
 * cent (the preview showed $1.00 + $0.10 = $1.09).
 */

/**
 * A body value as the server reads it (`js::parse_float`): numbers as they
 * are; text by its leading sign, digits and one dot only. Unlike `parseFloat`
 * it stops at an exponent, so "1e1" is 1, as the server will store it.
 */
function serverFloat(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return Number.NaN;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))/.exec(v);
  return m ? parseNum(m[1]) : Number.NaN;
}

/** The largest value the server's NUMERIC conversion accepts (`rust_decimal::Decimal::MAX`); beyond it, it stores 0. */
const DECIMAL_MAX = 7.922816251426434e28;

/** A value in millionths, as the server's 6-decimal rounding sees it (0 for non-numbers and out-of-range values). */
function micros(v: unknown): bigint {
  const x = serverFloat(v);
  if (!Number.isFinite(x) || Math.abs(x) > DECIMAL_MAX) return 0n;
  return BigInt(Math.round(x * 1e6));
}

/** `floor(n / d + 1/2)` for integers, d > 0: the server's half-up rounding. */
function roundDiv(n: bigint, d: bigint): bigint {
  const twice = n * 2n + d;
  const den = 2n * d;
  // BigInt division truncates toward zero; floor is wanted for negatives too.
  const q = twice / den;
  return twice % den !== 0n && twice < 0n ? q - 1n : q;
}

/** Whole cents for a dollar amount (a number or the text of an input), rounded like the server. */
export function toCents(v: unknown): number {
  return Number(roundDiv(micros(v), 10_000n));
}

export interface InvoiceTotals {
  /** Each line's amount in cents, in the order given. */
  lineCents: number[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

/** Subtotal, tax and total in cents for the given line amounts and tax rate (percent). */
export function invoiceTotals(lineAmounts: unknown[], taxRate: unknown): InvoiceTotals {
  const lineCents = lineAmounts.map(toCents);
  const subtotal = lineCents.reduce((s, c) => s + BigInt(c), 0n);
  const tax = roundDiv(subtotal * micros(taxRate), 100n * 1_000_000n);
  return {
    lineCents,
    subtotalCents: Number(subtotal),
    taxCents: Number(tax),
    totalCents: Number(subtotal + tax),
  };
}

/** `$12.34` (or `-$12.34`) for an amount in cents. */
export function fmtCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * `$1,240.50` (or `-$1,240.50`) for an amount in cents: fmtCents with
 * thousands separators, for text a client reads (the overdue reminder).
 */
export function fmtCentsGrouped(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}
