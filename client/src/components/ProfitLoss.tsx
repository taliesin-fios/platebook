// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { apiCall, errorMessage, useApi } from '../hooks/useApi';
import type { PnlReport } from '../types';
import { fmtMiles, fmtRate, mileageRateError, milesHave } from '../utils/mileage';

/** The server accepts years from 2000. */
const MIN_YEAR = 2000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const money = (n: number) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Monthly profit and loss for tax time: cash basis, with a CSV download.
 * A change of `refreshKey` loads the report again (after an expense is saved).
 */
export default function ProfitLoss({ refreshKey = 0 }: { refreshKey?: number }) {
  // null until the first answer, so the server picks "this year" in the account's time zone
  const [year, setYear] = useState<number | null>(null);
  const [thisYear, setThisYear] = useState<number | null>(null);
  const { data, loading, error, refetch } = useApi<PnlReport>(
    `/api/costs/pnl${year ? `?year=${year}` : ''}`,
    [year, refreshKey],
  );
  if (data && thisYear === null) setThisYear(data.year);

  const shown = year ?? data?.year ?? null;
  // While another year loads, don't show the previous year's numbers under the new label.
  const report = data && data.year === shown ? data : null;
  const go = (delta: number) => {
    if (shown !== null) setYear(shown + delta);
  };

  return (
    <div className="card mb-4">
      <div className="flex items-center justify-between mb-2">
        <div className="section-header mb-0">Profit &amp; Loss</div>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Previous year" onClick={() => go(-1)}
            disabled={shown === null || shown <= MIN_YEAR}
            className="px-2 text-navy disabled:opacity-30" style={{ minHeight: 'auto' }}>‹</button>
          <span className="text-sm font-medium text-navy">{shown ?? ''}</span>
          <button type="button" aria-label="Next year" onClick={() => go(1)}
            disabled={thisYear === null || shown === null || shown >= thisYear}
            className="px-2 text-navy disabled:opacity-30" style={{ minHeight: 'auto' }}>›</button>
        </div>
      </div>
      <p className="text-xs text-gray-400 mb-3">
        Paid invoices by the month they were paid, less ingredient costs of sessions held that month,
        the materials cost of paid invoices without a session, such as cake orders, and your other
        business expenses by the date you paid them.
        Mileage is each session&apos;s miles at your mileage rate for the year. Sales tax collected is
        shown apart and isn&apos;t income.
      </p>

      {loading && !report && <div className="text-sm text-gray-400">Loading…</div>}
      {error && !loading && <div className="text-sm text-red-600">Couldn&apos;t load the report.</div>}

      {report && <PnlTable report={report} onRateSaved={() => { void refetch(); }} />}
    </div>
  );
}

/**
 * One year's report: the monthly table, the notes under it and the CSV link.
 * The Other column shows once the year has other business expenses; Net
 * always takes them off. The Mileage column shows once the year has miles;
 * Net is then after mileage, and the net before mileage is listed under the
 * table. When the year has miles but no mileage rate, it offers to set that
 * year's rate.
 */
export function PnlTable({ report, onRateSaved }: { report: PnlReport; onRateSaved?: () => void }) {
  const { totals } = report;
  const hasMiles = totals.miles > 0;
  const hasOther = totals.other_expenses > 0;
  const net = (m: PnlReport['totals']) => (hasMiles ? m.net_after_mileage : m.net);
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-gray-500 text-right">
              <th className="text-left font-medium py-1">Month</th>
              <th className="font-medium py-1">Revenue</th>
              <th className="font-medium py-1">Costs</th>
              {hasOther && <th className="font-medium py-1">Other</th>}
              {hasMiles && <th className="font-medium py-1">Mileage</th>}
              <th className="font-medium py-1">{hasMiles ? 'Net after mileage' : 'Net'}</th>
            </tr>
          </thead>
          <tbody>
            {report.months.map(m => (
              <tr key={m.month} className="border-t border-gray-100 text-right">
                <td className="text-left py-1.5 text-navy">{MONTHS[m.month - 1]}</td>
                <td className="py-1.5">{money(m.revenue)}</td>
                <td className="py-1.5">{money(m.ingredient_costs)}</td>
                {hasOther && <td className="py-1.5">{money(m.other_expenses)}</td>}
                {hasMiles && <td className="py-1.5">{money(m.mileage)}</td>}
                <td className={`py-1.5 font-medium ${net(m) < 0 ? 'text-red-600' : 'text-navy'}`}>{money(net(m))}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-gray-200 text-right font-bold">
              <td className="text-left py-1.5 text-navy">Total</td>
              <td className="py-1.5">{money(totals.revenue)}</td>
              <td className="py-1.5">{money(totals.ingredient_costs)}</td>
              {hasOther && <td className="py-1.5">{money(totals.other_expenses)}</td>}
              {hasMiles && <td className="py-1.5">{money(totals.mileage)}</td>}
              <td className={`py-1.5 ${net(totals) < 0 ? 'text-red-600' : 'text-navy'}`}>{money(net(totals))}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {totals.miles_without_rate > 0 && (
        <SetYearRate key={report.year} year={report.year} miles={totals.miles_without_rate} onSaved={onRateSaved} />
      )}
      <div className="text-xs text-gray-500 mt-3 space-y-1">
        {hasOther && (
          <div>
            Other business expenses: {money(totals.other_expenses)} (in the Other column and taken off
            your net)
          </div>
        )}
        {hasMiles && (
          <>
            <div>
              Miles driven: {fmtMiles(totals.miles)}, mileage {money(totals.mileage)}
              {report.year_mileage_rate !== null && ` at your ${report.year} rate of ${fmtRate(report.year_mileage_rate)}`}
            </div>
            <div>Net before mileage: {money(totals.net)}</div>
          </>
        )}
        <div>Sales tax collected: {money(totals.sales_tax)}</div>
        <div>
          Booking deposits received: {money(report.deposits_received)} (not in the totals; if you
          put a deposit on an invoice it is already counted there)
        </div>
      </div>
      <button type="button"
        onClick={() => window.open(`/api/costs/pnl/export-csv?year=${report.year}`, '_blank')}
        className="mt-3 text-xs text-navy-mid font-medium border border-navy-mid px-2 py-1 rounded-lg"
        style={{ minHeight: 'auto' }}>Export CSV</button>
    </>
  );
}

/**
 * The year has miles but no mileage rate: says so, and takes that year's rate
 * right here (saved like the Settings card, only for this year).
 */
function SetYearRate({ year, miles, onSaved }: { year: number; miles: number; onSaved?: () => void }) {
  const [rate, setRate] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputId = `pnl-mileage-rate-${year}`;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const bad = rate.trim() === '' ? `Enter your ${year} mileage rate` : mileageRateError(year, rate);
    setProblem(bad);
    if (bad) return;
    setSaving(true);
    try {
      await apiCall('/api/settings', 'PUT', { mileage_rates: { [year]: rate.trim() } });
      setRate('');
      onSaved?.();
    } catch (err) {
      setProblem(errorMessage(err) || "Couldn't save the rate");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div role="note" className="mt-3 p-2.5 rounded-lg bg-warm-white border border-amber text-xs text-gray-700">
      <p>
        {milesHave(miles, `in ${year}`)} no mileage rate, so {miles === 1 ? 'it counts' : 'they count'} as $0.
        Set your {year} mileage rate here, or manage every year&apos;s rate
        in <Link to="/settings#mileage" className="font-semibold text-green-dark underline">Settings</Link>.
      </p>
      <form onSubmit={e => { void save(e); }} className="flex items-end gap-2 mt-2">
        <div>
          <label htmlFor={inputId} className="block font-medium text-gray-700 mb-1">Your {year} rate ($ per mile)</label>
          <input id={inputId} type="text" inputMode="decimal" autoComplete="off" placeholder="Not set"
            value={rate} onChange={e => setRate(e.target.value)}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${inputId}-error` : undefined}
            className="w-28 px-2 py-1.5 text-sm rounded-lg border border-gray-200" />
        </div>
        <button type="submit" disabled={saving}
          className="px-3 py-1.5 text-xs font-medium text-white bg-navy rounded-lg disabled:opacity-50"
          style={{ minHeight: 'auto' }}>{saving ? 'Saving…' : `Save ${year} rate`}</button>
      </form>
      {problem && <p id={`${inputId}-error`} role="alert" className="mt-1 text-red-600">{problem}</p>}
    </div>
  );
}
