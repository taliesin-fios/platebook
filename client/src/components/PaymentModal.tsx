// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Modal from './Modal';
import { errorMessage } from '../hooks/useApi';
import {
  MAX_PAYMENT_NOTE_LEN, PAYMENT_METHODS, paymentBody, paymentErrorField, paymentFormError,
  type PaymentBody, type PaymentField, type PaymentForm,
} from '../utils/invoicePayment';

interface PaymentModalProps {
  title: string;
  message?: ReactNode;
  /** The form as it opens: today (or the saved payment) and no method. */
  initial: PaymentForm;
  /** The account's today (YYYY-MM-DD): the latest paid date allowed. */
  today: string;
  /** The invoice's issue date, for the earliest paid date allowed. */
  issueDate?: string | null;
  confirmLabel: string;
  confirmClass?: string;
  /**
   * Saves. An error whose `code` names a field (INVALID_PAID_ON, …) is shown
   * at that field and keeps the dialog open; any other is shown below.
   */
  onConfirm: (body: PaymentBody) => Promise<unknown>;
  onCancel: () => void;
}

/**
 * Asks when and how an invoice was paid: the day the money came in (the
 * account's today by default), the method and an optional note. Rendered
 * only while open, like the other dialogs (see Modal).
 */
export default function PaymentModal({
  title, message, initial, today, issueDate, confirmLabel, confirmClass = 'bg-green-dark', onConfirm, onCancel,
}: PaymentModalProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const messageId = `${id}-message`;
  const errorId = `${id}-error`;
  const fid = (k: PaymentField) => `${id}-${k}`;
  const dateRef = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<PaymentForm>(initial);
  const [problem, setProblem] = useState<{ field: PaymentField | null; message: string } | null>(null);
  const [pending, setPending] = useState(false);
  const set = <K extends PaymentField>(k: K, v: PaymentForm[K]) => setForm(f => ({ ...f, [k]: v }));
  const invalid = (k: PaymentField) => problem?.field === k
    ? { 'aria-invalid': true as const, 'aria-describedby': errorId }
    : {};

  const focusField = (field: PaymentField | null) => {
    if (field) document.getElementById(fid(field))?.focus();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const bad = paymentFormError(form, today, issueDate);
    setProblem(bad);
    if (bad) { focusField(bad.field); return; }
    setPending(true);
    try {
      await onConfirm(paymentBody(form));
    } catch (err) {
      const field = paymentErrorField((err as { code?: unknown } | null)?.code);
      setProblem({ field, message: errorMessage(err) || "Couldn't save the payment" });
      // After the re-render that marks the field.
      setTimeout(() => focusField(field), 0);
    } finally {
      setPending(false);
    }
  };

  const label = 'block text-xs font-medium text-gray-700 mb-1';
  return (
    <Modal onClose={onCancel} locked={pending} labelledBy={titleId} describedBy={message ? messageId : undefined}
      initialFocus={dateRef} className="sheet-enter" style={{ maxHeight: '90vh', overflowY: 'auto' }}>
      <form onSubmit={e => { void submit(e); }} noValidate>
        <h2 id={titleId} className="font-display text-lg font-semibold text-navy mb-2">{title}</h2>
        {message && <p id={messageId} className="text-sm text-gray-600 mb-4">{message}</p>}
        <div className="space-y-3 mb-4">
          <div>
            <label htmlFor={fid('paid_on')} className={label}>Date paid</label>
            <input ref={dateRef} id={fid('paid_on')} type="date" value={form.paid_on} max={today} required
              onChange={e => set('paid_on', e.target.value)} {...invalid('paid_on')} />
            <p className="text-xs text-gray-500 mt-1">The day the money came in. Profit &amp; Loss counts it then.</p>
          </div>
          <div>
            <label htmlFor={fid('payment_method')} className={label}>Method <span className="font-normal text-gray-400">(optional)</span></label>
            <select id={fid('payment_method')} value={form.payment_method}
              onChange={e => set('payment_method', e.target.value)} {...invalid('payment_method')}>
              <option value="">Not recorded</option>
              {PAYMENT_METHODS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={fid('payment_note')} className={label}>Note <span className="font-normal text-gray-400">(optional, only you see it)</span></label>
            <input id={fid('payment_note')} type="text" autoComplete="off" maxLength={MAX_PAYMENT_NOTE_LEN}
              placeholder="e.g. check #1042" value={form.payment_note}
              onChange={e => set('payment_note', e.target.value)} {...invalid('payment_note')} />
          </div>
          {problem && <p id={errorId} role="alert" className="text-xs text-red-600">{problem.message}</p>}
        </div>
        <div className="flex gap-3">
          <button type="button" onClick={onCancel} disabled={pending}
            className="flex-1 py-3 rounded-xl border border-gray-200 text-gray-600 font-medium text-sm disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" disabled={pending}
            className={`flex-1 py-3 rounded-xl text-white font-medium text-sm ${confirmClass} disabled:opacity-60`}>
            {pending ? 'Working…' : confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
