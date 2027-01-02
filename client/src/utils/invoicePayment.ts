// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

// When and how an invoice was paid (server-rs/src/routes/invoice_payment.rs).
import type { PaymentMethod } from '../types/generated/PaymentMethod';
import { fmtSessionDate, zonedDateOfUtcTimestamp, zonedDateStrOffset } from './dateUtils';

/** The methods a chef can pick, with the names the page and the export use. */
export const PAYMENT_METHODS: ReadonlyArray<{ key: Exclude<PaymentMethod, 'stripe'>; label: string }> = [
  { key: 'cash', label: 'Cash' },
  { key: 'check', label: 'Check' },
  { key: 'card', label: 'Card' },
  { key: 'bank_transfer', label: 'Bank transfer' },
  { key: 'venmo', label: 'Venmo' },
  { key: 'zelle', label: 'Zelle' },
  { key: 'paypal', label: 'PayPal' },
  { key: 'cash_app', label: 'Cash App' },
  { key: 'other', label: 'Other' },
];

/** The method's name; '' when none is recorded. */
export function paymentMethodLabel(key: PaymentMethod | string | null | undefined): string {
  if (!key) return '';
  if (key === 'stripe') return 'Online (Stripe)';
  return PAYMENT_METHODS.find(m => m.key === key)?.label ?? '';
}

/**
 * The time zone a payment's day is read in: the account's, else UTC, as the
 * server's `accounts::local_clock` reads it. Not the browser's: one ahead of
 * UTC would offer a "today" that the server calls the future.
 */
export const paymentTimeZone = (timeZone: string | null | undefined): string => timeZone || 'UTC';

/** Today (YYYY-MM-DD) for a payment's day: the default and latest paid date. */
export const paymentToday = (timeZone: string | null | undefined, now: Date = new Date()): string =>
  zonedDateStrOffset(paymentTimeZone(timeZone), 0, now);

export const MAX_PAYMENT_NOTE_LEN = 200;
export const MIN_PAID_YEAR = 2000;

export interface PaymentForm {
  /** YYYY-MM-DD on the account's clock. */
  paid_on: string;
  /** A key, or '' for not recorded. */
  payment_method: string;
  payment_note: string;
}

export type PaymentField = keyof PaymentForm;

/** What the API takes when an invoice is marked paid, or its payment changed. */
export const paymentBody = (f: PaymentForm) => ({
  paid_on: f.paid_on,
  payment_method: f.payment_method || null,
  payment_note: f.payment_note.trim(),
});

export type PaymentBody = ReturnType<typeof paymentBody>;

/** A day `days` after a YYYY-MM-DD date, as YYYY-MM-DD. */
function shiftDay(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The first problem with the form, as the server would see it: the date is
 * required, not after `today` (the account's), not before 2000 and not more
 * than a year before the invoice's issue date; the note fits.
 */
export function paymentFormError(
  f: PaymentForm,
  today: string,
  issueDate?: string | null,
): { field: PaymentField; message: string } | null {
  const day = f.paid_on.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(new Date(`${day}T00:00:00Z`).getTime())) {
    return { field: 'paid_on', message: 'Enter the day the payment came in' };
  }
  if (day > today) return { field: 'paid_on', message: "The paid date can't be in the future" };
  if (Number(day.slice(0, 4)) < MIN_PAID_YEAR) {
    return { field: 'paid_on', message: 'The paid date must be in 2000 or later' };
  }
  if (issueDate && /^\d{4}-\d{2}-\d{2}$/.test(issueDate) && day < shiftDay(issueDate, -366)) {
    return { field: 'paid_on', message: "The paid date can't be more than a year before the invoice's issue date" };
  }
  if (f.payment_note.trim().length > MAX_PAYMENT_NOTE_LEN) {
    return { field: 'payment_note', message: `Keep the note to ${MAX_PAYMENT_NOTE_LEN} characters` };
  }
  return null;
}

/** The form field a server error code is about, if any. */
export function paymentErrorField(code: unknown): PaymentField | null {
  switch (code) {
    case 'INVALID_PAID_ON': return 'paid_on';
    case 'INVALID_PAYMENT_METHOD': return 'payment_method';
    case 'INVALID_PAYMENT_NOTE': return 'payment_note';
    default: return null;
  }
}

/**
 * "Paid Dec 30 · Check" (or "Paid Dec 30, 2025 · Check" with `withYear`):
 * the day on the account's clock (UTC if none is set), as Profit & Loss
 * counts it, and the
 * method when one is recorded. '' without a paid time.
 */
export function paidSummary(
  paidAt: string | null | undefined,
  method: string | null | undefined,
  timeZone: string | null | undefined,
  withYear = false,
): string {
  const day = zonedDateOfUtcTimestamp(paidAt, paymentTimeZone(timeZone));
  if (!day) return '';
  const when = `Paid ${fmtSessionDate(day, withYear ? 'MMM d, yyyy' : 'MMM d')}`;
  const how = paymentMethodLabel(method);
  return how ? `${when} · ${how}` : when;
}

/** The form for a paid invoice's payment as saved. */
export function savedPaymentForm(
  paidAt: string | null | undefined,
  method: string | null | undefined,
  note: string | null | undefined,
  timeZone: string | null | undefined,
  today: string,
): PaymentForm {
  return {
    paid_on: zonedDateOfUtcTimestamp(paidAt, paymentTimeZone(timeZone)) || today,
    payment_method: method && method !== 'stripe' ? method : '',
    payment_note: note ?? '',
  };
}
