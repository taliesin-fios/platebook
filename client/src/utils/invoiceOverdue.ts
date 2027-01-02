// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { InvoiceListItem } from '../types';
import { fmtSessionDate } from './dateUtils';
import { fmtCents, toCents } from './money';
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

/** The first word of a client's name ("Maria" for "Maria Okoro"), or ''. */
export function firstName(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] ?? '';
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
  const name = firstName(clientName);
  const amount = fmtCents(toCents(amountDue ?? 0));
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

/**
 * GET /api/invoices for a filter. Resolves null when `signal` was aborted
 * (the filter changed while it was loading), so a late reply for an old
 * filter never replaces the current list; [] when the request fails.
 */
export async function fetchInvoiceList(
  filter: InvoiceFilter,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<InvoiceListItem[] | null> {
  const q = filter !== 'all' ? `?status=${filter}` : '';
  try {
    const r = await fetchImpl(`/api/invoices${q}`, { signal });
    const data: unknown = r.ok ? await r.json() : [];
    if (signal.aborted) return null;
    return Array.isArray(data) ? data as InvoiceListItem[] : [];
  } catch {
    return signal.aborted ? null : [];
  }
}
