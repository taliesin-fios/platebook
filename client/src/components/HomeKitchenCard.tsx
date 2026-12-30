// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { Link } from 'react-router';
import type { HomeKitchenSummary } from '../types';
import { fmtSessionDate } from '../utils/dateUtils';
import { LIMIT_STATUS_TEXT, fmtDollars, limitStatus, weekLabel, type LimitStatus } from '../utils/homeKitchen';

const BAR: Record<LimitStatus, string> = { ok: 'bg-green-mid', close: 'bg-amber', over: 'bg-danger' };
const TEXT: Record<LimitStatus, string> = { ok: 'text-green-dark', close: 'text-olive font-semibold', over: 'text-danger font-semibold' };
const ICON: Record<LimitStatus, string> = { ok: '✓', close: '⚠', over: '⛔' };

/** One figure against its limit: the numbers, a bar and the status in words. */
function LimitRow({ id, label, detail, used, limit, fmt }: {
  id: string;
  label: string;
  detail: string;
  used: number;
  limit: number;
  fmt: (n: number) => string;
}) {
  const status = limitStatus(used, limit);
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  const left = status === 'over' ? `${fmt(used - limit)} over` : `${fmt(limit - used)} left`;
  return (
    <li data-testid={`home-kitchen-${id}`} data-status={status}>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span id={`home-kitchen-${id}-label`} className="text-gray-700 font-medium">{label}</span>
        <span className="font-semibold text-navy whitespace-nowrap">{fmt(used)} of {fmt(limit)}</span>
      </div>
      <div className="text-xs text-gray-500">{detail}</div>
      <div
        role="progressbar"
        aria-labelledby={`home-kitchen-${id}-label`}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
        aria-valuetext={`${fmt(used)} of ${fmt(limit)}: ${LIMIT_STATUS_TEXT[status]}, ${left}`}
        className="h-2 mt-1.5 rounded-full bg-gray-100 overflow-hidden"
      >
        <div className={`h-full rounded-full ${BAR[status]}`} style={{ width: `${pct}%` }} />
      </div>
      <div className={`text-xs mt-1 ${TEXT[status]}`}>
        <span aria-hidden="true">{ICON[status]} </span>{LIMIT_STATUS_TEXT[status]} · {left}
      </div>
    </li>
  );
}

/**
 * The Dashboard's home kitchen card: today's meals, this week's and the
 * year's sales against the chef's limits. Shown only while the limits are on.
 */
export function HomeKitchenCard({ summary }: { summary: HomeKitchenSummary }) {
  const limits = summary.limits;
  if (!summary.enabled || !limits) return null;
  const meals = (n: number) => n.toLocaleString('en-US');
  return (
    <section aria-labelledby="home-kitchen-title" className="card" data-testid="home-kitchen-card">
      <div className="flex items-start justify-between gap-2 mb-1">
        <h2 id="home-kitchen-title" className="font-semibold text-green-dark text-sm">Home kitchen limits</h2>
        <Link to="/settings#home-kitchen" className="text-xs text-navy-mid underline shrink-0">Change limits</Link>
      </div>
      <p className="text-xs text-gray-500 mb-3">
        A guide to your permit&apos;s limits. Platebook doesn&apos;t check legal compliance.
      </p>
      <ul className="space-y-3">
        {limits.meals_per_day != null && (
          <LimitRow id="day" label="Meals today" detail={fmtSessionDate(summary.date, 'EEEE, MMM d')}
            used={summary.day_meals} limit={limits.meals_per_day} fmt={meals} />
        )}
        {limits.meals_per_week != null && (
          <LimitRow id="week" label="Meals this week" detail={`${weekLabel(summary)} (Monday to Sunday)`}
            used={summary.week_meals} limit={limits.meals_per_week} fmt={meals} />
        )}
        {limits.annual_sales != null && (
          <LimitRow id="sales" label={`Sales in ${summary.year} so far`} detail="Paid invoices, as in Profit & Loss"
            used={summary.year_sales} limit={limits.annual_sales} fmt={fmtDollars} />
        )}
      </ul>
    </section>
  );
}

/**
 * The warning a session form shows when saving would go over a meal limit.
 * Advisory: saving still works.
 */
export function HomeKitchenWarning({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <div role="status" data-testid="home-kitchen-warning" className="p-3 rounded-xl border border-amber bg-warm-white text-sm text-olive">
      <div className="font-semibold mb-1"><span aria-hidden="true">⚠ </span>Over your home kitchen limit</div>
      {warnings.map(w => <p key={w} className="text-xs">{w}</p>)}
      <p className="text-xs text-gray-500 mt-1">You can still save. Check your county permit; Platebook doesn&apos;t check legal compliance.</p>
    </div>
  );
}
