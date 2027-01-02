// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState } from 'react';
import { useAppSettings } from '../App';
import { errorMessage } from '../hooks/useApi';
import { zonedDateStrOffset } from '../utils/dateUtils';
import {
  ACCOUNTANT_FILES, MONTH_NAMES, accountantExportFilename, accountantExportUrl, exportYears,
  monthRangeError, type AccountantFile,
} from '../utils/accountantExport';
import { downloadServerCsv } from '../utils/serverPdf';

/**
 * Export for your accountant: a year (or some of its months) as separate CSV
 * files: income, expenses and mileage log, whose totals match Profit & Loss
 * for the same months, and a QuickBooks Online bank-upload file.
 */
export default function AccountantExport({ thisYear: givenYear }: { thisYear?: number }) {
  // This year on the account's clock (Settings → time zone), as the server
  // reads it; the device's until settings load.
  const { timezone } = useAppSettings();
  const thisYear = givenYear ?? Number(zonedDateStrOffset(timezone, 0).slice(0, 4));
  // null until the chef picks a year, so the default follows the time zone
  // once settings arrive.
  const [pickedYear, setYear] = useState<number | null>(null);
  const year = pickedYear ?? thisYear;
  const [fromMonth, setFromMonth] = useState(1);
  const [toMonth, setToMonth] = useState(12);
  const [busy, setBusy] = useState<AccountantFile | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const period = { year, fromMonth, toMonth };
  const rangeError = monthRangeError(period);

  const download = async (file: AccountantFile) => {
    if (rangeError) return;
    const name = accountantExportFilename(file, period);
    setBusy(file);
    setProblem(null);
    setDone(null);
    try {
      await downloadServerCsv(accountantExportUrl(file, period), name);
      setDone(`Downloaded ${name}`);
    } catch (err) {
      setProblem(errorMessage(err) || "Couldn't download the file");
    } finally {
      setBusy(null);
    }
  };

  const select = 'w-full px-2 py-1.5 text-sm rounded-lg border border-gray-200 bg-white';
  return (
    <section className="card mb-4" aria-labelledby="accountant-export-title">
      <h2 id="accountant-export-title" className="section-header mb-1">Export for your accountant</h2>
      <p className="text-xs text-gray-500 mb-3">
        Spreadsheet (CSV) files your accountant or bookkeeping software can read, one download each.
        Income, expenses and mileage add up to Profit &amp; Loss for the same months.
      </p>

      <div className="grid grid-cols-3 gap-2 mb-1">
        <div>
          <label htmlFor="accountant-export-year" className="block text-xs font-medium text-gray-700 mb-1">Year</label>
          <select id="accountant-export-year" className={select} value={year}
            onChange={e => setYear(Number(e.target.value))}>
            {exportYears(thisYear).map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="accountant-export-from" className="block text-xs font-medium text-gray-700 mb-1">From</label>
          <select id="accountant-export-from" className={select} value={fromMonth}
            aria-invalid={rangeError ? true : undefined}
            aria-describedby={rangeError ? 'accountant-export-range-error' : undefined}
            onChange={e => setFromMonth(Number(e.target.value))}>
            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="accountant-export-to" className="block text-xs font-medium text-gray-700 mb-1">To</label>
          <select id="accountant-export-to" className={select} value={toMonth}
            aria-invalid={rangeError ? true : undefined}
            aria-describedby={rangeError ? 'accountant-export-range-error' : undefined}
            onChange={e => setToMonth(Number(e.target.value))}>
            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </div>
      </div>
      {rangeError && <p id="accountant-export-range-error" role="alert" className="text-xs text-red-600 mb-1">{rangeError}</p>}

      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3">
        {ACCOUNTANT_FILES.map(f => (
          <li key={f.file}>
            <button type="button" onClick={() => { void download(f.file); }}
              disabled={busy !== null || rangeError !== null}
              aria-describedby={`accountant-export-${f.file}-detail`}
              className="w-full text-left px-3 py-2 rounded-lg border border-navy-mid text-navy-mid disabled:opacity-50">
              <span className="block text-sm font-medium">
                {busy === f.file ? 'Downloading…' : `${f.label} (CSV)`}
              </span>
              <span id={`accountant-export-${f.file}-detail`} className="block text-xs text-gray-500">{f.detail}</span>
            </button>
          </li>
        ))}
      </ul>

      <p role="status" className="text-xs text-green-dark mt-2 min-h-4">{done}</p>
      {problem && <p role="alert" className="text-xs text-red-600">{problem}</p>}

      <details className="text-xs text-gray-500 mt-2">
        <summary className="cursor-pointer font-medium text-navy">About the QuickBooks file</summary>
        <p className="mt-1">
          In QuickBooks Online, go to Bank transactions, Link account, Upload from file. Upload it to an account
          QuickBooks doesn&apos;t already get from your bank, or each payment will show twice. Dates are
          day/month/year; choose that format when QuickBooks asks. Payments are what the client paid,
          sales tax included; ingredient and materials costs are negative. Mileage isn&apos;t a bank
          transaction, so it&apos;s only in the mileage log. QuickBooks takes up to 1,000 lines per upload:
          pick fewer months if you have more.
        </p>
      </details>
    </section>
  );
}
