// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useId, useState, type FormEvent } from 'react';
import { useAppSettings } from '../App';
import { apiCall, errorMessage, useApi } from '../hooks/useApi';
import type { BusinessExpense, ClientListItem, Id } from '../types';
import { fmtSessionDate, zonedDateStrOffset } from '../utils/dateUtils';
import { fmtCents } from '../utils/money';
import {
  EXPENSE_CATEGORIES, MAX_DESCRIPTION_LEN, MIN_EXPENSE_YEAR, categoryLabel, clientChoices, defaultExpenseDate,
  emptyExpenseForm, expenseBody, expenseFormError, formFromExpense, lastExpenseYear, totalCents, type ExpenseForm,
} from '../utils/businessExpenses';
import ConfirmModal from './ConfirmModal';
import { useToast } from './Toast';

/** At phone width a 44 px tap target; from `sm` up, as small as the text. */
const SMALL_TAP = 'inline-flex items-center justify-center min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0';

/**
 * Other business expenses (equipment, supplies, insurance, software…) for a
 * year: a list with edit and delete, and a form to add one. Profit & Loss and
 * the accountant export count them; `onChange` runs after every save or
 * delete so the page can refresh its report.
 */
export default function BusinessExpenses({ onChange }: { onChange?: () => void }) {
  const { show } = useToast();
  // "Today" and "this year" on the account's clock (Settings → time zone),
  // like the server's Profit & Loss; the device's date until settings load.
  const { timezone } = useAppSettings();
  const today = zonedDateStrOffset(timezone, 0);
  const thisYear = Number(today.slice(0, 4));
  // null until the chef pages to another year, so this year follows the
  // account's time zone once settings arrive.
  const [pickedYear, setYear] = useState<number | null>(null);
  const year = pickedYear ?? thisYear;
  const { data, loading, error, refetch } = useApi<BusinessExpense[]>(`/api/costs/expenses?year=${year}`, [year]);
  const { data: clients } = useApi<ClientListItem[]>('/api/clients');
  // null: no form open; 'new': adding; an id: editing that expense.
  const [editing, setEditing] = useState<'new' | Id | null>(null);
  const [deleting, setDeleting] = useState<BusinessExpense | null>(null);
  const headingId = useId();

  const rows = data ?? [];
  const counted = rows.filter(r => r.counted);

  const changed = async () => {
    await refetch();
    onChange?.();
  };

  const remove = async () => {
    if (!deleting) return;
    try {
      await apiCall(`/api/costs/expenses/${deleting.id}`, 'DELETE');
      setDeleting(null);
      if (editing === deleting.id) setEditing(null);
      show('Expense deleted', 'success');
      await changed();
    } catch (err) {
      show(errorMessage(err) || "Couldn't delete the expense", 'error');
    }
  };

  return (
    <section className="card mb-4" id="other-expenses" aria-labelledby={headingId}>
      <div className="flex items-center justify-between mb-2">
        <h2 id={headingId} className="section-header mb-0">Other business expenses</h2>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Previous year" onClick={() => setYear(year - 1)}
            disabled={year <= MIN_EXPENSE_YEAR}
            className={`${SMALL_TAP} px-2 text-navy disabled:opacity-30`}>‹</button>
          <span className="text-sm font-medium text-navy">{year}</span>
          <button type="button" aria-label="Next year" onClick={() => setYear(year + 1)}
            disabled={year >= lastExpenseYear(thisYear)}
            className={`${SMALL_TAP} px-2 text-navy disabled:opacity-30`}>›</button>
        </div>
      </div>
      <p className="text-xs text-gray-400 mb-3">
        What you spend to run the business apart from ingredients and mileage, such as equipment, insurance
        or software. Profit &amp; Loss takes them off your net in the month you paid them, and the export for
        your accountant lists them. The categories are for your own records; your accountant decides where
        each one goes on a tax return.
      </p>

      {loading && !data && <div className="text-sm text-gray-400">Loading…</div>}
      {error && !loading && <div className="text-sm text-red-600">Couldn&apos;t load the expenses.</div>}

      {data && rows.length === 0 && editing !== 'new' && (
        <div className="text-sm text-gray-400 py-2">No other expenses in {year} yet.</div>
      )}

      {rows.length > 0 && (
        <ul className="divide-y divide-gray-100 mb-2" aria-label={`Other business expenses in ${year}`}>
          {rows.map(r => (
            <li key={r.id} className="py-2">
              {editing === r.id ? (
                <ExpenseEditor
                  initial={formFromExpense(r)}
                  clients={clients ?? []}
                  clientName={r.client_name}
                  submitLabel="Save changes"
                  onCancel={() => setEditing(null)}
                  onSave={async body => {
                    await apiCall<BusinessExpense>(`/api/costs/expenses/${r.id}`, 'PUT', body);
                    setEditing(null);
                    show('Expense saved', 'success');
                    await changed();
                  }}
                />
              ) : (
                <ExpenseRow expense={r} onEdit={() => setEditing(r.id)} onDelete={() => setDeleting(r)} />
              )}
            </li>
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <div className="flex justify-between text-sm font-semibold text-navy border-t-2 border-gray-200 pt-2 mb-3">
          <span>Total counted in {year}</span>
          <span>{fmtCents(totalCents(counted))}</span>
        </div>
      )}

      {editing === 'new' ? (
        <ExpenseEditor
          initial={emptyExpenseForm(defaultExpenseDate(year, today))}
          clients={clients ?? []}
          submitLabel="Add expense"
          onCancel={() => setEditing(null)}
          onSave={async body => {
            const saved = await apiCall<BusinessExpense>('/api/costs/expenses', 'POST', body);
            setEditing(null);
            show('Expense added', 'success');
            // Show the year the new expense is in.
            const savedYear = Number(saved.expense_date.slice(0, 4));
            if (savedYear !== year) setYear(savedYear);
            else await refetch();
            onChange?.();
          }}
        />
      ) : (
        <button type="button" onClick={() => setEditing('new')}
          className="text-xs text-navy-mid font-medium border border-navy-mid px-2 py-1 rounded-lg"
          style={{ minHeight: 'auto' }}>Add an expense</button>
      )}

      <ConfirmModal
        open={deleting !== null}
        title="Delete this expense?"
        message={deleting ? `${categoryLabel(deleting.category)}, ${fmtCents(deleting.amount_cents)} on ${fmtSessionDate(deleting.expense_date, 'MMM d, yyyy')}. Profit & Loss stops counting it.` : undefined}
        onConfirm={remove}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}

export function ExpenseRow({ expense: r, onEdit, onDelete }: { expense: BusinessExpense; onEdit: () => void; onDelete: () => void }) {
  const what = r.description || categoryLabel(r.category);
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-sm font-medium text-navy break-words">{what}</div>
        <div className="text-xs text-gray-500">
          {fmtSessionDate(r.expense_date, 'MMM d')} · {categoryLabel(r.category)}
          {r.client_name ? ` · ${r.client_name}` : ''}
          {!r.counted && ' · counts from its date'}
        </div>
      </div>
      <div className="text-right shrink-0">
        <div className="text-sm font-semibold text-navy">{fmtCents(r.amount_cents)}</div>
        <div className="flex gap-2 justify-end mt-0.5">
          <button type="button" onClick={onEdit} aria-label={`Edit ${what}, ${fmtCents(r.amount_cents)}`}
            className={`${SMALL_TAP} text-xs text-navy-mid underline`}>Edit</button>
          <button type="button" onClick={onDelete} aria-label={`Delete ${what}, ${fmtCents(r.amount_cents)}`}
            className={`${SMALL_TAP} text-xs text-danger underline`}>Delete</button>
        </div>
      </div>
    </div>
  );
}

type Body = ReturnType<typeof expenseBody>;

export function ExpenseEditor({ initial, clients, clientName = null, submitLabel, onSave, onCancel }: {
  initial: ExpenseForm;
  clients: ClientListItem[];
  /** The saved expense's client name, shown even if that client was removed. */
  clientName?: string | null;
  submitLabel: string;
  onSave: (body: Body) => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const [form, setForm] = useState<ExpenseForm>(initial);
  const [problem, setProblem] = useState<{ field: keyof ExpenseForm | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof ExpenseForm>(k: K, v: ExpenseForm[K]) => setForm(f => ({ ...f, [k]: v }));
  const fid = (k: keyof ExpenseForm) => `${id}-${k}`;
  const errorId = `${id}-error`;
  const invalid = (k: keyof ExpenseForm) => problem?.field === k
    ? { 'aria-invalid': true as const, 'aria-describedby': errorId }
    : {};

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = expenseFormError(form);
    setProblem(bad);
    if (bad) {
      document.getElementById(fid(bad.field))?.focus();
      return;
    }
    setSaving(true);
    try {
      await onSave(expenseBody(form));
    } catch (err) {
      setProblem({ field: null, message: errorMessage(err) || "Couldn't save the expense" });
    } finally {
      setSaving(false);
    }
  };

  const label = 'block text-xs font-medium text-gray-700 mb-1';
  const choices = clientChoices(clients, { client_id: initial.client_id, client_name: clientName });
  return (
    <form onSubmit={e => { void submit(e); }} noValidate
      className="p-3 rounded-xl bg-warm-white border border-gray-100 space-y-3"
      aria-label={submitLabel === 'Add expense' ? 'Add an expense' : 'Edit expense'}>
      {/* One column at phone width: a date field doesn't shrink below its own width. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="min-w-0">
          <label htmlFor={fid('expense_date')} className={label}>Date paid</label>
          <input id={fid('expense_date')} type="date" value={form.expense_date} required
            onChange={e => set('expense_date', e.target.value)} {...invalid('expense_date')} />
        </div>
        <div className="min-w-0">
          <label htmlFor={fid('amount')} className={label}>Amount</label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
            <input id={fid('amount')} type="text" inputMode="decimal" autoComplete="off" placeholder="0.00" required
              value={form.amount} onChange={e => set('amount', e.target.value)} className="pl-7"
              {...invalid('amount')} />
          </div>
        </div>
      </div>
      <div>
        <label htmlFor={fid('category')} className={label}>Category</label>
        <select id={fid('category')} value={form.category}
          onChange={e => set('category', e.target.value as ExpenseForm['category'])}>
          {EXPENSE_CATEGORIES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor={fid('description')} className={label}>Description <span className="font-normal text-gray-400">(optional)</span></label>
        <input id={fid('description')} type="text" autoComplete="off" maxLength={MAX_DESCRIPTION_LEN}
          placeholder="What it was for, e.g. stand mixer"
          value={form.description} onChange={e => set('description', e.target.value)} {...invalid('description')} />
      </div>
      {choices.length > 0 && (
        <div>
          <label htmlFor={fid('client_id')} className={label}>Client <span className="font-normal text-gray-400">(optional)</span></label>
          <select id={fid('client_id')} value={form.client_id} onChange={e => set('client_id', e.target.value)}>
            <option value="">No client</option>
            {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </div>
      )}
      {problem && <p id={errorId} role="alert" className="text-xs text-red-600">{problem.message}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={saving}
          className="flex-1 py-2 text-sm font-medium text-white bg-navy rounded-lg disabled:opacity-50">
          {saving ? 'Saving…' : submitLabel}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}
          className="flex-1 py-2 text-sm font-medium text-gray-600 border border-gray-200 rounded-lg disabled:opacity-50">
          Cancel
        </button>
      </div>
    </form>
  );
}
