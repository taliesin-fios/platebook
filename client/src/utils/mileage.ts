// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Mileage for Profit & Loss: round-trip miles on each session, counted at the
 * chef's own rate in dollars per mile for the session's year (Settings →
 * Mileage rates). There is no default rate: it's the chef's (their tax
 * adviser's, or the IRS standard rate for that year). The server checks the
 * same limits (server-rs routes/sessions.rs and routes/settings.rs) and does
 * the P&L math (routes/pnl.rs).
 */

/** Most round-trip miles a session takes (`MAX_MILES`). */
export const MAX_MILES = 10_000;
/** Highest mileage rate accepted, dollars per mile (`MAX_MILEAGE_RATE`). */
export const MAX_MILEAGE_RATE = 10;
/** Years a mileage rate may be set for (`MILEAGE_YEARS`). */
export const MIN_MILEAGE_YEAR = 2000;
export const MAX_MILEAGE_YEAR = 2100;

const NUMBER_RE = /^\s*\+?(\d+\.?\d*|\.\d+)\s*$/;

/** A value the server takes for an optional amount: blank is "none", else a plain number in range. */
function rangeError(v: string, max: number, what: string): string | null {
  if (v.trim() === '') return null;
  if (!NUMBER_RE.test(v) || Number(v) > max) return `${what} must be a number from 0 to ${max.toLocaleString('en-US')}`;
  return null;
}

/** Why a "Miles driven" input can't be saved, or null if it can (blank = not recorded). */
export const milesError = (v: string): string | null => rangeError(v, MAX_MILES, 'Miles driven');

/** Why a year's mileage rate input can't be saved, or null if it can (blank = no rate for that year). */
export const mileageRateError = (year: number | string, v: string): string | null =>
  rangeError(v, MAX_MILEAGE_RATE, `The ${year} mileage rate`);

/** Why a year typed to add to the mileage rates can't be added, or null if it can. */
export function mileageYearError(v: string): string | null {
  const t = v.trim();
  const year = Number(t);
  if (!/^\d{4}$/.test(t) || year < MIN_MILEAGE_YEAR || year > MAX_MILEAGE_YEAR) {
    return `Enter a year from ${MIN_MILEAGE_YEAR} to ${MAX_MILEAGE_YEAR}`;
  }
  return null;
}

/** An input's text for the API: blank → null (clears it), else the text the server parses. */
export const optionalNumber = (v: string): string | null => (v.trim() === '' ? null : v.trim());

/** `1 mi`, `42.5 mi`, `1,234 mi`. */
export function fmtMiles(miles: number): string {
  return `${miles.toLocaleString('en-US', { maximumFractionDigits: 1 })} mi`;
}

/**
 * A count of miles as the subject of a sentence, with an optional phrase
 * after the noun: "1 mile has", "30 miles in 2026 have", "0.5 miles have".
 */
export function milesHave(miles: number, after = ''): string {
  const n = miles.toLocaleString('en-US', { maximumFractionDigits: 1 });
  const tail = after ? ` ${after}` : '';
  return miles === 1 ? `${n} mile${tail} has` : `${n} miles${tail} have`;
}

/** `$0.655/mi`, `$0.70/mi`: at least two decimal places, three when the rate has them. */
export function fmtRate(rate: number): string {
  return `$${rate.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}/mi`;
}

/**
 * The years the Mileage rates card lists: this year, every year with a saved
 * rate and every year with miles, newest first.
 */
export function mileageYears(thisYear: number, rates: Record<string, number>, yearsWithMiles: number[]): number[] {
  const years = new Set<number>([thisYear, ...yearsWithMiles, ...Object.keys(rates).map(Number)]);
  return [...years].filter(y => Number.isInteger(y)).sort((a, b) => b - a);
}

/** A rate input's text as a comparable value: '' for blank, else the number's plain form ("0.70" → "0.7"). */
function normalizedRate(text: string): string {
  const t = text.trim();
  if (t === '') return '';
  return NUMBER_RE.test(t) ? String(Number(t)) : t;
}

/**
 * The rates to send on a Settings save: only the years whose input differs
 * from the rate loaded with the page (blank = clear that year). A year left
 * as loaded isn't sent, so a stale Settings tab can't clear or overwrite a
 * rate saved meanwhile elsewhere (the P&L card, another tab). Null when
 * nothing changed, so the save can leave `mileage_rates` out.
 */
export function changedMileageRates(
  loaded: Record<string, number>,
  drafts: Record<string, string>,
): Record<string, string> | null {
  const changed = Object.entries(drafts)
    .filter(([year, text]) => normalizedRate(text) !== (year in loaded ? normalizedRate(String(loaded[year])) : ''))
    .map(([year, text]) => [year, text.trim()] as const);
  return changed.length ? Object.fromEntries(changed) : null;
}
