// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { InvoiceListItem } from '../types';
import { fmtSessionDate } from './dateUtils';
import { fmtCentsGrouped, toCents } from './money';
import { plural } from './plural';

/**
 * The invoice list's filters. `overdue` is the server's own rule
 * (GET /api/invoices?status=overdue, and the dashboard's overdue count in
 * routes/costs.rs): sent, unpaid, due before the account's local today.
 */
export const INVOICE_FILTERS = ['all', 'draft', 'sent', 'overdue', 'paid', 'void'] as const;
export type InvoiceFilter = (typeof INVOICE_FILTERS)[number];

/** The filter a `?status=` URL value asks for; `all` for anything else. */
export function invoiceFilterFromParam(value: string | null | undefined): InvoiceFilter {
  return (INVOICE_FILTERS as readonly string[]).includes(value ?? '') ? value as InvoiceFilter : 'all';
}

/** Whole days from `from` to `to`, both YYYY-MM-DD (negative when `to` is earlier). */
function daysBetween(from: string, to: string): number {
  const ms = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * How many days an invoice is overdue on `today` (the account's local date,
 * `zonedDateStrOffset(timezone, 0)`), or null when it isn't: only a sent
 * invoice can be (a draft hasn't reached the client; paid and void are
 * settled), and only from the day after its due date.
 */
export function daysOverdue(due: string | null | undefined, status: string | null | undefined, today: string): number | null {
  if (status !== 'sent' || !due) return null;
  const day = due.slice(0, 10);
  if (!DATE_RE.test(day) || !DATE_RE.test(today)) return null;
  const days = daysBetween(day, today);
  return days > 0 ? days : null;
}

/** "1 day overdue" / "12 days overdue". */
export const overdueLabel = (days: number): string => `${plural(days, 'day', 'days')} overdue`;

/** Titles that don't make a greeting on their own ("Hi Dr," reads wrong). */
const TITLES = new Set(['dr', 'mr', 'mrs', 'ms', 'mx', 'prof', 'rev', 'sir', 'dame', 'fr']);
/** Words anywhere in a name that mark a household or a business rather than a person. */
const GROUP_WORDS = new Set(['household', 'family', 'llc', 'inc', 'corp', 'ltd']);
/** Last words that mark a business ("Fig & Thyme Catering", "Acme Co."). */
const BUSINESS_ENDINGS = new Set(['co', 'company', 'catering', 'events', 'group', 'llc', 'inc', 'corp', 'ltd']);

/** A word without its case or its trailing punctuation ("Inc." → "inc"). */
const bare = (w: string) => w.toLowerCase().replace(/[.,;:!?]+$/, '');
/** The name with its trailing punctuation trimmed, for "Hi {name},". */
const trimEnd = (s: string) => s.replace(/[\s.,;:!?]+$/, '');
/** A title ("Dr.", "Prof") or an initial ("J", "J."), which can't be greeted alone. */
const isTitleOrInitial = (w: string) => w.endsWith('.') || TITLES.has(bare(w)) || bare(w).length === 1;

/**
 * The name to greet a client by: their first name ("Maria" for "Maria
 * Okoro", and for "Okoro, Maria"), or the whole name when the first word is
 * a title or an initial ("Dr. Maria Okoro", "J Okoro"), the name is a couple
 * ("Maria and Sam Okoro", "Maria & Sam"), a household ("The Okoro Family" →
 * "Okoro Family") or a business ("Fig & Thyme LLC", "Acme Catering").
 * Trailing punctuation is trimmed. '' without a name.
 */
export function greetingName(name: string | null | undefined): string {
  let words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && bare(words[0]) === 'the') words = words.slice(1);
  if (words.length === 0) return '';
  const whole = trimEnd(words.join(' '));
  const lower = words.map(bare);
  if (
    whole.includes('&')
    || lower.some(w => GROUP_WORDS.has(w))
    || BUSINESS_ENDINGS.has(lower[lower.length - 1])
    || lower.slice(1, -1).includes('and')
  ) {
    return whole;
  }
  // "Okoro, Maria": the given name comes after the comma.
  if (words.length > 1 && words[0].endsWith(',')) {
    const surname = trimEnd(words[0]);
    const given = words.slice(1);
    return isTitleOrInitial(given[0]) ? trimEnd(`${given.join(' ')} ${surname}`) : trimEnd(given[0]);
  }
  if (isTitleOrInitial(words[0])) return whole;
  return trimEnd(words[0]);
}

export interface ReminderInput {
  clientName: string | null | undefined;
  invoiceNumber: string;
  /** What's still owed, in dollars. */
  amountDue: number | string | null | undefined;
  dueDate: string | null | undefined;
  /** The client's invoice link (GET /api/invoices/:id/client-link). */
  link: string;
  /** The business or chef name on the invoice, for the sign-off. */
  signOff?: string | null;
}

/**
 * A short, polite payment reminder for the chef to paste into their own
 * email or text. Nothing is sent from the app.
 */
export function reminderText({ clientName, invoiceNumber, amountDue, dueDate, link, signOff }: ReminderInput): string {
  const name = greetingName(clientName);
  const amount = fmtCentsGrouped(toCents(amountDue ?? 0));
  const due = dueDate ? fmtSessionDate(dueDate, 'MMMM d, yyyy', '') : '';
  const lines = [
    `Hi ${name || 'there'},`,
    '',
    `Just a friendly reminder that invoice ${invoiceNumber} for ${amount}${due ? ` was due on ${due}` : ' is still open'}. You can view it here:`,
    link,
    '',
    "If you've already paid, thank you, and please ignore this note.",
    '',
    'Thank you,',
  ];
  const sign = (signOff ?? '').trim();
  if (sign) lines.push(sign);
  return lines.join('\n');
}

/** What fetchInvoiceList resolves when the list couldn't be loaded. */
export const LIST_LOAD_FAILED = 'failed' as const;
/** What fetchInvoiceList resolves when the server says the chef isn't signed in (401). */
export const LIST_SIGNED_OUT = 'signed-out' as const;
/** Why the list didn't load, for invoiceListView. */
export type InvoiceListFailure = typeof LIST_LOAD_FAILED | typeof LIST_SIGNED_OUT;

/**
 * GET /api/invoices for a filter. Resolves null when `signal` was aborted
 * (the filter changed while it was loading), so a late reply for an old
 * filter never replaces the current list; LIST_SIGNED_OUT when the sign-in
 * has ended (401); LIST_LOAD_FAILED when the request fails otherwise or the
 * reply isn't a list, so a failure never reads as "no invoices".
 */
export async function fetchInvoiceList(
  filter: InvoiceFilter,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<InvoiceListItem[] | InvoiceListFailure | null> {
  const q = filter !== 'all' ? `?status=${filter}` : '';
  try {
    const r = await fetchImpl(`/api/invoices${q}`, { signal });
    if (signal.aborted) return null;
    if (r.status === 401) return LIST_SIGNED_OUT;
    const data: unknown = r.ok ? await r.json() : null;
    if (signal.aborted) return null;
    return Array.isArray(data) ? data as InvoiceListItem[] : LIST_LOAD_FAILED;
  } catch {
    return signal.aborted ? null : LIST_LOAD_FAILED;
  }
}

/** What the invoice list shows. */
export type InvoiceListView = 'loading' | 'failed' | 'signed-out' | 'no-overdue' | 'no-invoices' | 'list';

/**
 * Which state the invoice list is in. A failed load says so on every tab:
 * it is never shown as the empty Overdue ("✅ No overdue invoices") or
 * empty All state. An ended sign-in says to sign in again rather than to
 * check the connection.
 */
export function invoiceListView(
  { loading, failure, count, filter }: { loading: boolean; failure: InvoiceListFailure | null; count: number; filter: InvoiceFilter },
): InvoiceListView {
  if (loading) return 'loading';
  if (failure) return failure;
  if (count > 0) return 'list';
  return filter === 'overdue' ? 'no-overdue' : 'no-invoices';
}

/** The "Copy reminder" button for one invoice, given which invoice's reminder is being made. */
export interface CopyReminderButton {
  /** This invoice's reminder is being made. */
  copying: boolean;
  /** Another invoice's reminder is being made; this one waits for it. */
  waiting: boolean;
  /** Set while either: a tap does nothing. */
  disabled: boolean;
  text: string;
  label: string;
  /** A short visible note while waiting (the button's description), or null. */
  hint: string | null;
}

/**
 * One reminder is made at a time, because they all go to the one clipboard:
 * two at once could leave the first tapped on it. While one is being made,
 * every other Copy button says so instead of ignoring the tap.
 */
export function copyReminderButton(busyId: number | null, invoiceId: number, invoiceNumber: string): CopyReminderButton {
  const copying = busyId === invoiceId;
  const waiting = busyId !== null && !copying;
  return {
    copying,
    waiting,
    disabled: copying || waiting,
    text: copying ? '📋 Copying…' : '📋 Copy reminder',
    label: copying ? `Copying reminder for ${invoiceNumber}` : `Copy reminder for ${invoiceNumber}`,
    hint: waiting ? 'Wait, copying another reminder' : null,
  };
}
