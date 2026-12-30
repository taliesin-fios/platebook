// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { Link, useNavigate } from 'react-router';
import PageHeader from '../components/PageHeader';
import { useApi } from '../hooks/useApi';
import { fmtCents } from '../utils/money';
import { fmtSessionDate } from '../utils/dateUtils';
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_STYLE } from '../utils/eventQuote';
import type { QuoteListItem } from '../types';

/** Saved event quotes, newest first. */
export default function QuoteList() {
  const navigate = useNavigate();
  const { data: quotes, loading, error, refetch } = useApi<QuoteListItem[]>('/api/quotes');

  return (
    <div className="page">
      <PageHeader
        title="Event quotes"
        back="/costs"
        subtitle="Dinner parties and events"
        action={
          <button onClick={() => navigate('/quotes/new')} className="text-white text-sm font-medium" style={{ minHeight: 'auto' }}>
            + New quote
          </button>
        }
      />
      <div className="px-4 pt-4 pb-28">
        {loading ? (
          <div className="text-center text-gray-500 pt-8">Loading…</div>
        ) : error ? (
          <div className="card text-center py-8">
            <p className="text-sm text-gray-500 mb-3">Could not load your quotes.</p>
            <button type="button" className="text-sm font-medium text-green-dark" onClick={() => refetch()}>Try again</button>
          </div>
        ) : !quotes || quotes.length === 0 ? (
          <div className="card text-center py-8">
            <div className="text-2xl mb-2" aria-hidden="true">🍽️</div>
            <p className="text-sm text-gray-600 mb-1">No quotes yet.</p>
            <p className="text-xs text-gray-500 mb-4">Price a dinner party or event by the guest, print the quote, and make the invoice when they say yes.</p>
            <Link to="/quotes/new" className="inline-block px-4 py-2.5 bg-navy text-white rounded-xl text-sm font-semibold">
              Quote an event
            </Link>
          </div>
        ) : (
          <ul className="space-y-3">
            {quotes.map(q => (
              <li key={q.id}>
                <Link to={`/quotes/${q.id}`} className="card block hover:shadow-card-hover transition-shadow">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                        <span className="text-sm font-bold text-navy truncate">{q.event_name || 'Event quote'}</span>
                        <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${QUOTE_STATUS_STYLE[q.status]}`}>
                          {QUOTE_STATUS_LABEL[q.status]}
                        </span>
                      </div>
                      <div className="text-xs text-gray-500">
                        {[
                          q.client_name,
                          q.event_date ? fmtSessionDate(q.event_date, 'MMM d, yyyy') : null,
                          q.guests === null ? null : `${q.guests} ${q.guests === 1 ? 'guest' : 'guests'}`,
                          q.invoice_id ? 'Invoiced' : null,
                        ].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    {q.total_cents === null ? (
                      <div className="text-xs text-danger shrink-0">Can&apos;t price this quote</div>
                    ) : (
                      <div className="text-base font-bold text-navy shrink-0">{fmtCents(q.total_cents)}</div>
                    )}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
