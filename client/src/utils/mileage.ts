// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Mileage for Profit & Loss: round-trip miles on each session, counted at the
 * chef's own rate in dollars per mile (Settings). There is no default rate:
 * it's the chef's (their tax adviser's, or the IRS standard rate for the year).
 * The server checks the same limits (server-rs routes/sessions.rs and
 * routes/settings.rs) and does the P&L math (routes/pnl.rs).
 */

/** Most round-trip miles a session takes (`MAX_MILES`). */
export const MAX_MILES = 10_000;
/** Highest mileage rate accepted, dollars per mile (`MAX_MILEAGE_RATE`). */
export const MAX_MILEAGE_RATE = 10;

const NUMBER_RE = /^\s*\+?(\d+\.?\d*|\.\d+)\s*$/;

/** A value the server takes for an optional amount: blank is "none", else a plain number in range. */
function rangeError(v: string, max: number, what: string): string | null {
  if (v.trim() === '') return null;
  if (!NUMBER_RE.test(v) || Number(v) > max) return `${what} must be a number from 0 to ${max.toLocaleString('en-US')}`;
  return null;
}

/** Why a "Miles driven" input can't be saved, or null if it can (blank = not recorded). */
export const milesError = (v: string): string | null => rangeError(v, MAX_MILES, 'Miles driven');

/** Why a "Mileage rate" input can't be saved, or null if it can (blank = no rate). */
export const mileageRateError = (v: string): string | null => rangeError(v, MAX_MILEAGE_RATE, 'Mileage rate');

/** An input's text for the API: blank → null (clears it), else the text the server parses. */
export const optionalNumber = (v: string): string | null => (v.trim() === '' ? null : v.trim());

/** `42.5 mi`, `1,234 mi`. */
export function fmtMiles(miles: number): string {
  return `${miles.toLocaleString('en-US', { maximumFractionDigits: 1 })} mi`;
}

/** `$0.655/mi`, `$0.70/mi`: at least two decimal places, three when the rate has them. */
export function fmtRate(rate: number): string {
  return `$${rate.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}/mi`;
}

/**
 * Miles × rate in whole cents, rounded once at the end, half a cent up, like
 * the server's `money::quantity_times_rate`. Miles are kept to a tenth and
 * the rate to a tenth of a cent, so this is exact integer math.
 */
export function mileageCents(miles: number, rate: number): number {
  const tenths = Math.round(miles * 10);
  const milli = Math.round(rate * 1000);
  // tenths of a mile × thousandths of a dollar = hundredths of a cent
  return Math.floor((tenths * milli + 50) / 100);
}
