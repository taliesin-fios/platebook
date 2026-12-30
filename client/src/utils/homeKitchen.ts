// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Home kitchen limits (California MEHKO mode): an opt-in guide to the meals a
 * day, meals a week and annual gross sales a home kitchen permit allows. The
 * chef keeps their own limits in Settings; the server checks the same ranges
 * (server-rs routes/home_kitchen.rs) and counts the meals and sales
 * (GET /api/home-kitchen/summary). Only sessions the chef marks "Made in my
 * home kitchen" count toward the meal limits: the permit covers the chef's own
 * kitchen, not meals cooked in a client's. The app doesn't check legal
 * compliance.
 */
import type { HomeKitchenLimits, HomeKitchenSummary } from '../types';
import { fmtSessionDate } from './dateUtils';
import { plural } from './plural';

/**
 * California's 2026 limits for a Microenterprise Home Kitchen Operation, the
 * figures the Settings card fills in when the limits are turned on. They are
 * only a starting point: counties issue the permits and the state adjusts the
 * sales limit each year. This is the one place these numbers live.
 *
 * Sources: California Health and Safety Code §113825 (30 meals a day, 90
 * meals a week, as amended by AB 1325, 2023) and the California Department of
 * Public Health's "MEHKO Adjusted Gross Annual Sales Limit 2026" ($110,442).
 */
export const CALIFORNIA_MEHKO_LIMITS_2026 = {
  meals_per_day: 30,
  meals_per_week: 90,
  annual_sales: 110_442,
} as const;

/** Bounds the server accepts (`MAX_MEALS_*`, `MAX_ANNUAL_SALES` in routes/home_kitchen.rs). */
export const MAX_MEALS_SERVED = 1_000;
export const MAX_MEALS_PER_DAY = 1_000;
export const MAX_MEALS_PER_WEEK = 7_000;
export const MAX_ANNUAL_SALES = 100_000_000;

/** From this share of a limit on, the status reads "getting close". */
export const CLOSE_TO_LIMIT = 0.8;

export type LimitStatus = 'ok' | 'close' | 'over';

/** Where `used` stands against `limit`: over it, at 80% or more of it, or fine. */
export function limitStatus(used: number, limit: number): LimitStatus {
  if (used > limit) return 'over';
  if (used >= limit * CLOSE_TO_LIMIT) return 'close';
  return 'ok';
}

/** The status in words, so colour is never the only signal. */
export const LIMIT_STATUS_TEXT: Record<LimitStatus, string> = {
  ok: 'Fine',
  close: 'Getting close',
  over: 'Over the limit',
};

const WHOLE_RE = /^\s*\d+\s*$/;
const MONEY_RE = /^\s*\d+(\.\d{1,2})?\s*$/;

/** A whole number typed in a text box, or null when blank (or not one). */
export function wholeOrNull(v: string): number | null {
  return WHOLE_RE.test(v) ? Number(v) : null;
}

/** Why a session's "Meals served" input can't be saved, or null if it can (blank = count the servings). */
export function mealsServedError(v: string): string | null {
  if (v.trim() === '') return null;
  const n = wholeOrNull(v);
  if (n === null || n > MAX_MEALS_SERVED) return `Meals served must be a whole number from 0 to ${MAX_MEALS_SERVED.toLocaleString('en-US')}`;
  return null;
}

/** The meals a session counts: its meals served, or its servings when none was entered. */
export function mealsCounted(mealsServed: string | number | null | undefined, servings: number | null | undefined): number {
  if (typeof mealsServed === 'number') return mealsServed;
  const n = typeof mealsServed === 'string' ? wholeOrNull(mealsServed) : null;
  return n ?? (servings || 0);
}

/**
 * New sessions start ticked "Made in my home kitchen" while the limits are
 * on; the chef unticks it for a session cooked in a client's kitchen.
 */
export const NEW_SESSION_PREPARED_AT_HOME = true;

/** A session's saved mark as the checkbox: ticked only for 1 (null = not marked, which doesn't count). */
export function isPreparedAtHome(v: 0 | 1 | null | undefined): boolean {
  return v === 1;
}

/** The meals a session adds toward the limits: none unless it's made in the home kitchen. */
export function mealsTowardLimits(
  preparedAtHome: boolean,
  mealsServed: string | number | null | undefined,
  servings: number | null | undefined,
): number {
  return preparedAtHome ? mealsCounted(mealsServed, servings) : 0;
}

/** Whether the "Meals served" input is on screen: only for a session made in the home kitchen, while the limits are on. */
function mealsShown(limitsOn: boolean, preparedAtHome: boolean): boolean {
  return limitsOn && preparedAtHome;
}

/**
 * The home kitchen fields a new session sends. The mark goes only while the
 * limits are on; otherwise the session is left unmarked (null), like every
 * session from before the limits were turned on. Meals served goes only while
 * its input is shown: a value left in the hidden input (typed, then the box
 * unticked) would otherwise be checked by the server and could refuse the
 * save over a field the chef can't see.
 */
export function newSessionHomeFields(
  limitsOn: boolean,
  draft: { prepared_at_home: boolean; meals_served: string },
): { prepared_at_home: boolean | null; meals_served: number | null } {
  return {
    prepared_at_home: limitsOn ? draft.prepared_at_home : null,
    meals_served: mealsShown(limitsOn, draft.prepared_at_home) ? wholeOrNull(draft.meals_served) : null,
  };
}

/**
 * The home kitchen fields that saving a session's costs sends (PUT, where a
 * field left out keeps its saved value). Nothing while the limits are off.
 *
 * - The mark goes only when it says something: the session was already marked
 *   (0 or 1), or the chef ticked the box. An unmarked session (null) opens
 *   unticked, so saving its costs without ticking keeps it unmarked rather
 *   than turning it into "No", and it stays in the Dashboard's "not marked
 *   yet" count.
 * - Meals served goes only while its input is shown (box ticked). Unticked,
 *   it's left out, so the saved value is kept (it doesn't count anyway) and a
 *   value left in the hidden input can't make the server refuse the save.
 */
export function editCostsHomeFields(
  limitsOn: boolean,
  saved: 0 | 1 | null | undefined,
  draft: { prepared_at_home: boolean; meals_served: string },
): { prepared_at_home?: boolean; meals_served?: number | null } {
  if (!limitsOn) return {};
  const out: { prepared_at_home?: boolean; meals_served?: number | null } = {};
  if (saved === 0 || saved === 1 || draft.prepared_at_home) out.prepared_at_home = draft.prepared_at_home;
  if (mealsShown(limitsOn, draft.prepared_at_home)) out.meals_served = wholeOrNull(draft.meals_served);
  return out;
}

/** The Settings card's inputs, as typed. */
export interface LimitsDraft {
  enabled: boolean;
  meals_per_day: string;
  meals_per_week: string;
  annual_sales: string;
}

/** The card's inputs for the saved limits (blank where none is saved). */
export function limitsDraftFrom(saved: HomeKitchenLimits | null | undefined): LimitsDraft {
  const text = (n: number | null | undefined) => (n == null ? '' : String(n));
  return {
    enabled: !!saved?.enabled,
    meals_per_day: text(saved?.meals_per_day),
    meals_per_week: text(saved?.meals_per_week),
    annual_sales: text(saved?.annual_sales),
  };
}

/** Turning the limits on fills any blank limit with California's 2026 figure. */
export function turnOn(draft: LimitsDraft): LimitsDraft {
  const fill = (v: string, n: number) => (v.trim() === '' ? String(n) : v);
  return {
    enabled: true,
    meals_per_day: fill(draft.meals_per_day, CALIFORNIA_MEHKO_LIMITS_2026.meals_per_day),
    meals_per_week: fill(draft.meals_per_week, CALIFORNIA_MEHKO_LIMITS_2026.meals_per_week),
    annual_sales: fill(draft.annual_sales, CALIFORNIA_MEHKO_LIMITS_2026.annual_sales),
  };
}

/** Why the limits can't be saved, or null if they can. Only checked while they're on. */
export function limitsDraftError(d: LimitsDraft): string | null {
  if (!d.enabled) return null;
  const day = wholeOrNull(d.meals_per_day);
  if (day === null || day < 1 || day > MAX_MEALS_PER_DAY) return `Meals per day must be a whole number from 1 to ${MAX_MEALS_PER_DAY.toLocaleString('en-US')}`;
  const week = wholeOrNull(d.meals_per_week);
  if (week === null || week < 1 || week > MAX_MEALS_PER_WEEK) return `Meals per week must be a whole number from 1 to ${MAX_MEALS_PER_WEEK.toLocaleString('en-US')}`;
  const sales = MONEY_RE.test(d.annual_sales) ? Number(d.annual_sales) : null;
  if (sales === null || sales < 1 || sales > MAX_ANNUAL_SALES) return `Annual gross sales must be an amount from $1 to $${MAX_ANNUAL_SALES.toLocaleString('en-US')} (no commas)`;
  return null;
}

/**
 * The `home_kitchen` value to save: the limits as numbers. While off, a limit
 * that isn't a valid number is left out (kept blank) rather than refused.
 * `undefined` when there's nothing to save (never turned on, nothing typed).
 */
export function limitsPayload(d: LimitsDraft, saved: HomeKitchenLimits | null | undefined): HomeKitchenLimits | undefined {
  const day = wholeOrNull(d.meals_per_day);
  const week = wholeOrNull(d.meals_per_week);
  const sales = MONEY_RE.test(d.annual_sales) ? Number(d.annual_sales) : null;
  if (!saved && !d.enabled && day === null && week === null && sales === null) return undefined;
  const inRange = (n: number | null, max: number) => (n !== null && n >= 1 && n <= max ? n : null);
  return {
    enabled: d.enabled,
    meals_per_day: inRange(day, MAX_MEALS_PER_DAY),
    meals_per_week: inRange(week, MAX_MEALS_PER_WEEK),
    annual_sales: inRange(sales, MAX_ANNUAL_SALES),
  };
}

/** "Mon, Dec 28 – Sun, Jan 3": the summary's week. */
export function weekLabel(s: Pick<HomeKitchenSummary, 'week_start' | 'week_end'>): string {
  return `${fmtSessionDate(s.week_start, 'EEE, MMM d')} – ${fmtSessionDate(s.week_end, 'EEE, MMM d')}`;
}

/** Whole dollars, "$110,442". */
export const fmtDollars = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

const mealsText = (n: number) => plural(n, 'meal', 'meals');

/**
 * Warnings for saving a session with `meals` meals on the summary's date:
 * one for the day and one for the week, each only if saving would go over
 * that limit. The summary must leave out the session being saved (its
 * `exclude_session`) and be for the session's date. Empty when the limits
 * are off.
 */
export function limitWarnings(summary: HomeKitchenSummary | null, meals: number): string[] {
  const limits = summary?.limits;
  if (!summary?.enabled || !limits) return [];
  const out: string[] = [];
  const day = summary.day_meals + meals;
  if (limits.meals_per_day != null && day > limits.meals_per_day) {
    out.push(`This makes ${mealsText(day)} on ${fmtSessionDate(summary.date, 'EEE, MMM d')}, over your limit of ${limits.meals_per_day} a day.`);
  }
  const week = summary.week_meals + meals;
  if (limits.meals_per_week != null && week > limits.meals_per_week) {
    out.push(`This makes ${mealsText(week)} in the week of ${weekLabel(summary)}, over your limit of ${limits.meals_per_week} a week.`);
  }
  return out;
}
