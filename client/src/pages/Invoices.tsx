// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { format } from 'date-fns';
import { parseLocalDate, zonedDateOfUtcTimestamp, zonedDateStrOffset } from '../utils/dateUtils';
import { signOut, useAppSettings } from '../App';
import PageHeader from '../components/PageHeader';
import { useCopyReminder } from '../components/CopyReminder';
import type { InvoiceListItem } from '../types';
import { pressable } from '../utils/keyboardActivate';
import { paymentMethodLabel, paymentTimeZone } from '../utils/invoicePayment';
import {
  INVOICE_FILTERS, copyReminderButton, daysOverdue, fetchInvoiceList, invoiceFilterFromParam, invoiceListView, overdueLabel,
  type InvoiceFilter, type InvoiceListFailure,
} from '../utils/invoiceOverdue';

const STATUS_CONFIG: Record<string, { label: string; bg: string; text: string }> = {
  draft: { label: 'Draft', bg: 'bg-gray-100',  text: 'text-gray-600' },
  sent:  { label: 'Sent',  bg: 'bg-blue-100',  text: 'text-blue-700' },
  paid:  { label: 'Paid',  bg: 'bg-green-100', text: 'text-green-700' },
  void:  { label: 'Void',  bg: 'bg-red-100',   text: 'text-red-600' },
};
const FILTER_LABELS: Record<InvoiceFilter, string> = {
  all: 'All', draft: 'Draft', sent: 'Sent', overdue: 'Overdue', paid: 'Paid', void: 'Void',
};

const fmt$ = (v: number | string | null | undefined) => `$${(parseFloat(String(v)) || 0).toFixed(2)}`;
const fmtDate = (str: string | null) => {
  try { return format(parseLocalDate(str), 'MMM d, yyyy'); } catch { return str; }
};

export default function Invoices() {
  const navigate      = useNavigate();
  const { timezone }  = useAppSettings();
  // The filter lives in ?status= so links open it (the dashboard's overdue
  // alert and the Costs page open ?status=overdue).
  const [searchParams, setSearchParams] = useSearchParams();
  const filter = invoiceFilterFromParam(searchParams.get('status'));
  const setFilter = (f: InvoiceFilter) =>
    setSearchParams(f === 'all' ? {} : { status: f }, { replace: true });
  const [invoices, setInvoices]   = useState<InvoiceListItem[]>([]);
  const [loading,  setLoading]    = useState(true);
  const [failure,  setFailure]    = useState<InvoiceListFailure | null>(null);
  // Bumped by "Try again" to load the same filter again.
  const [attempt,  setAttempt]    = useState(0);
  const { copyReminder, busyId, dialog } = useCopyReminder();
  // The account's today, as the server's overdue count uses (not the device's).
  const today = zonedDateStrOffset(timezone, 0);

  useEffect(() => {
    // A reply for a filter the chef has already left is ignored.
    const ctrl = new AbortController();
    setLoading(true);
    void fetchInvoiceList(filter, ctrl.signal).then(rows => {
      if (rows === null) return;
      if (Array.isArray(rows)) {
        setInvoices(rows);
        setFailure(null);
      } else {
        setInvoices([]);
        setFailure(rows);
      }
      setLoading(false);
    });
    return () => ctrl.abort();
  }, [filter, attempt]);
  const view = invoiceListView({ loading, failure, count: invoices.length, filter });

  return (
    <div className="page">
      <PageHeader
        title="Invoices"
        action={
          <button
            onClick={() => navigate('/invoices/new')}
            className="text-white text-sm font-medium"
            style={{ minHeight: 'auto' }}
          >
            + New
          </button>
        }
      />

      {/* Filter tabs */}
      <div className="flex gap-1 px-4 py-2 overflow-x-auto border-b border-gray-100 bg-white sticky top-[57px] z-10">
        {INVOICE_FILTERS.map(f => (
          <button
            key={f}
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors ${
              filter === f
                ? 'bg-navy text-white'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            {FILTER_LABELS[f]}
          </button>
        ))}
      </div>

      <div className="px-4 pt-4 space-y-3 pb-24">
        {view === 'loading' ? (
          [1,2,3].map(i => <div key={i} className="skeleton h-20 rounded-2xl" />)
        ) : view === 'failed' ? (
          <div className="card text-center py-12" role="alert">
            <div className="text-gray-500 font-medium mb-4">
              Couldn&apos;t load invoices. Check your connection and try again.
            </div>
            <button onClick={() => setAttempt(a => a + 1)} className="btn-primary text-sm px-4 py-2">
              Try again
            </button>
          </div>
        ) : view === 'signed-out' ? (
          <div className="card text-center py-12" role="alert">
            <div className="text-gray-500 font-medium mb-4">
              Your sign-in has ended. Sign in again to see your invoices.
            </div>
            {/* The app's own sign-out: clears this device's offline copies, then opens sign-in. */}
            <button onClick={() => { void signOut(); }} className="btn-primary text-sm px-4 py-2">
              Sign in again
            </button>
          </div>
        ) : view === 'no-overdue' ? (
          <div className="card text-center py-12">
            <div className="text-3xl mb-3">✅</div>
            <div className="text-gray-500 font-medium mb-1">No overdue invoices</div>
            <div className="text-xs text-gray-400">Every sent invoice is paid or not due yet</div>
          </div>
        ) : view === 'no-invoices' ? (
          <div className="card text-center py-12">
            <div className="text-3xl mb-3">🧾</div>
            <div className="text-gray-500 font-medium mb-1">No invoices yet</div>
            <div className="text-xs text-gray-400 mb-4">Create from a session or client record</div>
            <button
              onClick={() => navigate('/invoices/new')}
              className="btn-primary text-sm px-4 py-2"
            >
              Create Invoice
            </button>
          </div>
        ) : (
          invoices.map(inv => {
            const cfg = STATUS_CONFIG[inv.status] || STATUS_CONFIG.draft;
            const late = daysOverdue(inv.due_date, inv.status, today);
            const number = inv.invoice_number || `INV-${inv.id}`;
            const copy = copyReminderButton(busyId, inv.id, number);
            const hintId = `copy-hint-${inv.id}`;
            return (
              // The card opens the invoice when clicked anywhere but its
              // action; keyboard and screen readers get the pressable part
              // below, with Copy reminder beside it rather than inside it.
              <div
                key={inv.id}
                className="card cursor-pointer hover:shadow-card-hover transition-shadow"
                onClick={() => navigate(`/invoices/${inv.id}`)}
              >
                <div {...pressable} className="flex items-start justify-between gap-3 rounded-xl">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 mb-0.5">
                      <span className="text-sm font-bold text-navy">
                        {number}
                      </span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${cfg.bg} ${cfg.text}`}>
                        {cfg.label}
                      </span>
                      {late !== null && (
                        <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-red-100 text-red-600">
                          Overdue
                        </span>
                      )}
                      {inv.email_failed_at && (inv.status === 'draft' || inv.status === 'sent') && (
                        <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-red-100 text-red-600"
                          title="The last email of this invoice failed. Open it to try again.">
                          ⚠ Email failed
                        </span>
                      )}
                    </div>
                    <div className="text-sm text-gray-700 truncate">
                      {inv.client_name || inv.client_name_ref || 'No client'}
                    </div>
                    <div className="text-xs text-gray-400 mt-0.5">
                      {inv.status === 'paid' && inv.paid_at ? (
                        <span className="text-green-600 font-medium">
                          {/* The day it was paid on the account's clock (UTC if none is set), and how. */}
                          ✓ Paid {fmtDate(zonedDateOfUtcTimestamp(inv.paid_at, paymentTimeZone(timezone)))}
                          {inv.payment_method && ` · ${paymentMethodLabel(inv.payment_method)}`}
                        </span>
                      ) : inv.status === 'paid' ? (
                        // Marked paid before dates were recorded: Profit & Loss leaves it out.
                        <span>
                          <span className="text-green-600 font-medium">✓ Paid</span>
                          {' · '}<span className="font-medium text-olive">date not recorded</span>
                        </span>
                      ) : inv.due_date ? (
                        <span className={late !== null ? 'text-red-500 font-medium' : ''}>
                          Due {fmtDate(inv.due_date)}{late !== null && ` · ${overdueLabel(late)}`}
                        </span>
                      ) : inv.issue_date ? (
                        `Issued ${fmtDate(inv.issue_date)}`
                      ) : null}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-base font-bold text-navy">{fmt$(inv.total)}</div>
                    {inv.status !== 'paid' && inv.issue_date && (
                      <div className="text-xs text-gray-400 mt-0.5">
                        {fmtDate(inv.issue_date)}
                      </div>
                    )}
                  </div>
                </div>
                {late !== null && (
                  <div className="mt-2 pt-2 border-t border-gray-100 flex items-center justify-end gap-2">
                    {copy.hint && (
                      <span id={hintId} className="text-xs text-gray-500">{copy.hint}</span>
                    )}
                    <button
                      onClick={e => { e.stopPropagation(); if (!copy.disabled) void copyReminder(inv.id); }}
                      aria-label={copy.label}
                      aria-busy={copy.copying}
                      aria-disabled={copy.disabled}
                      aria-describedby={copy.hint ? hintId : undefined}
                      title="Copy a short payment reminder with the client's invoice link, to paste into your own email or text. Nothing is sent."
                      className={`text-xs font-semibold text-navy px-3 rounded-full border border-gray-200 bg-warm-white hover:bg-blue-light transition-colors aria-disabled:opacity-60 ${copy.copying ? 'aria-disabled:cursor-wait' : 'aria-disabled:cursor-not-allowed'}`}
                    >
                      {copy.text}
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {dialog}
    </div>
  );
}
