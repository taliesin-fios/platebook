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

/** A value in millionths, as the server's 6-decimal rounding sees it (0 for non-numbers). */
function micros(v: unknown): bigint {
  const x = parseNum(v);
  return Number.isFinite(x) ? BigInt(Math.round(x * 1e6)) : 0n;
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
