// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { QuoteDetail, QuoteInputs, QuoteStatus } from '../types';
import { type RoundTo, isBadAmount, isBadMargin, isBadPct, readNumber } from './cakePricing';
import { fmtSessionDate } from './dateUtils';
import { fmtCents, toCents } from './money';

/**
 * The event quote page's form: what the chef types, as text, and how it
 * becomes the request body. The server prices it (server-rs/src/quotes.rs,
 * POST /api/quotes/price) so the page, the saved quote, its PDF and its
 * invoice draft all use one calculation; this file only reads and checks
 * the typed values, the way the cake calculator reads them (`readNumber`:
 * "1,250", "$40" and "1,5" mean what the chef meant).
 */

/** Limits the server checks too (server-rs/src/quotes.rs). */
export const MAX_GUESTS = 10_000;
export const MAX_SERVICE_FEE_PCT = 50;
export const MAX_QUOTE_TAX_PCT = 30;
export const MAX_COURSES = 30;
export const MAX_EXTRAS = 30;
export const MAX_RECIPES_PER_COURSE = 30;

export const QUOTE_STATUS_LABEL: Record<QuoteStatus, string> = {
  draft: 'Draft',
  sent: 'Sent',
  accepted: 'Accepted',
  declined: 'Declined',
};

export const QUOTE_STATUS_STYLE: Record<QuoteStatus, string> = {
  draft: 'bg-gray-100 text-gray-600',
  sent: 'bg-blue-100 text-blue-700',
  accepted: 'bg-green-100 text-green-700',
  declined: 'bg-red-100 text-red-600',
};

/**
 * A row's React key: stays with the row when one above it is removed, so the
 * fields (and the focus) stay with the right course or extra. Never sent.
 */
let lastRowKey = 0;
export const newRowKey = (): number => ++lastRowKey;

export interface CourseState {
  rowKey: number;
  name: string;
  recipeIds: number[];
  /** Food cost per guest, as typed. */
  foodCost: string;
}

export interface ExtraState {
  rowKey: number;
  description: string;
  amount: string;
}

export interface QuoteFormState {
  /** '' for no client. */
  clientId: string;
  status: QuoteStatus;
  eventName: string;
  /** YYYY-MM-DD or ''. */
  eventDate: string;
  guests: string;
  courses: CourseState[];
  labourHours: string;
  hourlyRate: string;
  extras: ExtraState[];
  travelMiles: string;
  travelRate: string;
  marginPct: string;
  /** The chef's own price per guest; '' to use the margin. */
  pricePerGuest: string;
  roundTo: RoundTo;
  serviceFeePct: string;
  taxPct: string;
  depositMode: 'percent' | 'amount';
  depositValue: string;
  message: string;
}

export const STARTING_QUOTE: QuoteFormState = {
  clientId: '',
  status: 'draft',
  eventName: '',
  eventDate: '',
  guests: '',
  courses: [
    { rowKey: newRowKey(), name: 'Starter', recipeIds: [], foodCost: '' },
    { rowKey: newRowKey(), name: 'Main', recipeIds: [], foodCost: '' },
    { rowKey: newRowKey(), name: 'Dessert', recipeIds: [], foodCost: '' },
  ],
  labourHours: '',
  hourlyRate: '',
  extras: [],
  travelMiles: '',
  travelRate: '',
  marginPct: '30',
  pricePerGuest: '',
  roundTo: 5,
  serviceFeePct: '',
  taxPct: '',
  depositMode: 'percent',
  depositValue: '',
  message: '',
};

/** A field that can't be used yet, for marking it and saying why. */
export type QuoteFieldError =
  | 'guests'
  | 'food_cost'
  | 'labour'
  | 'extras'
  | 'travel'
  | 'margin'
  | 'price_per_guest'
  | 'service_fee'
  | 'tax'
  | 'deposit';

export const QUOTE_ERROR_TEXT: Record<QuoteFieldError, string> = {
  guests: `Enter the number of guests: a whole number from 1 to ${MAX_GUESTS.toLocaleString('en-US')}.`,
  food_cost: 'A course\u2019s food cost isn\u2019t a number I can read, or is below zero.',
  labour: 'Your hours or hourly rate aren\u2019t numbers I can read.',
  extras: 'An extra\u2019s amount isn\u2019t a number I can read, or is below zero.',
  travel: 'The miles or rate a mile aren\u2019t numbers I can read.',
  margin: 'Enter a profit margin from 0 to 90%, or set your own price per guest.',
  price_per_guest: 'Your price per guest isn\u2019t a number I can read.',
  service_fee: `Enter a service fee from 0 to ${MAX_SERVICE_FEE_PCT}%, or leave it blank.`,
  tax: `Enter a sales tax from 0 to ${MAX_QUOTE_TAX_PCT}%, or leave it blank.`,
  deposit: 'Enter a deposit from 0 to 100%, or an amount in dollars, or leave it blank.',
};

/** True unless the guests are a whole number from 1 to MAX_GUESTS. */
export function isBadGuests(v: string): boolean {
  const n = readNumber(v);
  return !(Number.isInteger(n) && n >= 1 && n <= MAX_GUESTS);
}

const blank = (v: string) => v.trim() === '';

/** What has to be fixed before the quote can be priced, in the page's order. */
export function quoteErrors(s: QuoteFormState): QuoteFieldError[] {
  const errors: QuoteFieldError[] = [];
  if (isBadGuests(s.guests)) errors.push('guests');
  if (s.courses.some(c => isBadAmount(c.foodCost))) errors.push('food_cost');
  if (isBadAmount(s.labourHours) || isBadAmount(s.hourlyRate)) errors.push('labour');
  if (s.extras.some(e => isBadAmount(e.amount))) errors.push('extras');
  if (isBadAmount(s.travelMiles) || isBadAmount(s.travelRate)) errors.push('travel');
  if (blank(s.pricePerGuest) && isBadMargin(s.marginPct)) errors.push('margin');
  if (isBadAmount(s.pricePerGuest)) errors.push('price_per_guest');
  if (isBadPct(s.serviceFeePct, MAX_SERVICE_FEE_PCT)) errors.push('service_fee');
  if (isBadPct(s.taxPct, MAX_QUOTE_TAX_PCT)) errors.push('tax');
  const badDeposit = s.depositMode === 'percent' ? isBadPct(s.depositValue, 100) : isBadAmount(s.depositValue);
  if (badDeposit) errors.push('deposit');
  return errors;
}

/** A checked amount: blank is 0. */
const num = (v: string) => (blank(v) ? 0 : readNumber(v));

/** The pricing inputs for the server, or null while something can't be read. */
export function toInputs(s: QuoteFormState): QuoteInputs | null {
  if (quoteErrors(s).length > 0) return null;
  return {
    guests: readNumber(s.guests),
    courses: s.courses.map(c => ({
      name: c.name.trim(),
      recipe_ids: c.recipeIds,
      food_cost_per_guest: num(c.foodCost),
    })),
    labour_hours: num(s.labourHours),
    hourly_rate: num(s.hourlyRate),
    // A blank line is left out.
    extras: s.extras
      .filter(e => e.description.trim() !== '' || num(e.amount) > 0)
      .map(e => ({ description: e.description.trim(), amount: num(e.amount) })),
    travel_miles: num(s.travelMiles),
    travel_rate: num(s.travelRate),
    margin_pct: blank(s.marginPct) || isBadMargin(s.marginPct) ? 0 : readNumber(s.marginPct),
    price_per_guest: blank(s.pricePerGuest) ? null : readNumber(s.pricePerGuest),
    round_to: s.roundTo,
    service_fee_pct: num(s.serviceFeePct),
    tax_pct: num(s.taxPct),
    deposit_mode: s.depositMode,
    deposit_value: num(s.depositValue),
  };
}

/** The body of POST /api/quotes and PUT /api/quotes/:id, or null while it can't be priced. */
export function toBody(s: QuoteFormState) {
  const inputs = toInputs(s);
  if (!inputs) return null;
  return {
    client_id: s.clientId ? Number(s.clientId) : null,
    status: s.status,
    event_name: s.eventName.trim(),
    event_date: s.eventDate || null,
    message: s.message.trim(),
    inputs,
  };
}

/** Amounts back into the form: blank for 0, so empty fields stay empty. */
const text = (n: number) => (n ? String(n) : '');

/** A saved quote as the form shows it. */
export function fromDetail(q: QuoteDetail): QuoteFormState {
  const i = q.inputs;
  return {
    clientId: q.client_id ? String(q.client_id) : '',
    status: q.status,
    eventName: q.event_name,
    eventDate: q.event_date ?? '',
    guests: String(i.guests),
    courses: i.courses.map(c => ({
      rowKey: newRowKey(), name: c.name, recipeIds: c.recipe_ids, foodCost: text(c.food_cost_per_guest),
    })),
    labourHours: text(i.labour_hours),
    hourlyRate: text(i.hourly_rate),
    extras: i.extras.map(e => ({ rowKey: newRowKey(), description: e.description, amount: text(e.amount) })),
    travelMiles: text(i.travel_miles),
    travelRate: text(i.travel_rate),
    marginPct: String(i.margin_pct),
    pricePerGuest: i.price_per_guest === null ? '' : String(i.price_per_guest),
    roundTo: i.round_to,
    serviceFeePct: text(i.service_fee_pct),
    taxPct: text(i.tax_pct),
    depositMode: i.deposit_mode,
    depositValue: text(i.deposit_value),
    message: q.message,
  };
}

/** `quote-spring-supper-2027-04-17.pdf`, like the server's filename. */
export function quoteFilename(q: Pick<QuoteDetail, 'event_name' | 'client_name' | 'event_date'>): string {
  const name = (q.event_name || q.client_name || 'event')
    .trim()
    .split(/\s+/)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '') || 'event';
  return `quote-${name}${q.event_date ? `-${q.event_date}` : ''}.pdf`;
}

/** "18" for 18, "8.75" for 8.75. */
const pct = (n: number) => String(n);

/**
 * The quote as plain text for the chef to paste into a message or an email:
 * the event, the menu, the price lines (the same ones the PDF and the invoice
 * draft get), total and deposit. Never the chef's costs or margin.
 */
export function quoteText(q: QuoteDetail, businessName?: string | null): string {
  const p = q.pricing;
  const i = q.inputs;
  const names = new Map(q.recipes.map(r => [r.id, r.name]));
  const guests = `${p.guests} ${p.guests === 1 ? 'guest' : 'guests'}`;
  const date = q.event_date ? fmtSessionDate(q.event_date, 'EEEE, MMMM d, yyyy') : '';
  const lines: string[] = [];
  if (businessName?.trim()) lines.push(businessName.trim());
  lines.push(`Quote: ${q.event_name || 'Your event'}${date ? `, ${date}` : ''} (${guests})`);
  if (q.client_name) lines.push(`Prepared for ${q.client_name}`);
  const menu = i.courses
    .map(c => {
      const dishes = c.recipe_ids.map(id => names.get(id)).filter(Boolean).join(', ');
      return c.name && dishes ? `${c.name}: ${dishes}` : c.name || dishes;
    })
    .filter(Boolean);
  if (menu.length) lines.push('', 'Menu', ...menu);
  lines.push('', `Menu: ${p.guests} \u00d7 ${fmtCents(p.per_guest_cents)} = ${fmtCents(p.menu_cents)}`);
  if (p.service_fee_cents > 0) lines.push(`Service fee (${pct(i.service_fee_pct)}%): ${fmtCents(p.service_fee_cents)}`);
  i.extras.forEach(e => {
    if (e.amount > 0) lines.push(`${e.description || 'Extra'}: ${fmtCents(toCents(e.amount))}`);
  });
  if (p.travel_cents > 0) lines.push(`Travel: ${fmtCents(p.travel_cents)}`);
  if (p.tax_cents > 0) {
    lines.push(`Subtotal: ${fmtCents(p.subtotal_cents)}`, `Tax (${pct(i.tax_pct)}%): ${fmtCents(p.tax_cents)}`);
  }
  lines.push(`Total: ${fmtCents(p.total_cents)} (${fmtCents(p.total_per_guest_cents)} a guest)`);
  if (p.deposit_cents > 0) {
    lines.push(`Deposit to book: ${fmtCents(p.deposit_cents)}, then ${fmtCents(p.balance_cents)}`);
  }
  if (q.message) lines.push('', q.message);
  return lines.join('\n');
}
