// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import Modal from './Modal';
import { useToast } from './Toast';
import { apiCall, errorMessage } from '../hooks/useApi';
import { APP_NAME } from '../constants';
import type { ClientLink, Invoice } from '../types';
import { reminderText } from '../utils/invoiceOverdue';

/** The reminder for a saved invoice, from the server's copy of it and the client's link. */
async function loadReminder(invoiceId: number): Promise<string> {
  const [inv, link] = await Promise.all([
    apiCall<Invoice>(`/api/invoices/${invoiceId}`),
    apiCall<ClientLink>(`/api/invoices/${invoiceId}/client-link`),
  ]);
  return reminderText({
    clientName: inv.client_name || inv.client_name_ref,
    invoiceNumber: inv.invoice_number || `INV-${inv.id}`,
    amountDue: inv.total,
    dueDate: inv.due_date,
    link: link.url,
    signOff: inv.business_name || inv.chef_name,
  });
}

/** Shown when the browser won't copy: the reminder as text to select and copy by hand. */
function ReminderTextDialog({ text, onClose }: { text: string; onClose: () => void }) {
  const titleId = useId();
  const helpId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  return (
    <Modal onClose={onClose} labelledBy={titleId} describedBy={helpId} initialFocus={fieldRef} className="sheet-enter">
      <h2 id={titleId} className="font-display text-lg font-semibold text-navy mb-2">Copy this reminder</h2>
      <p id={helpId} className="text-sm text-gray-600 mb-3">
        This browser didn&apos;t let {APP_NAME} copy it. Select the text below, copy it, and paste it into your own
        email or text to the client. Nothing is sent from {APP_NAME}.
      </p>
      <textarea
        ref={fieldRef}
        readOnly
        value={text}
        aria-label="Reminder text"
        rows={9}
        onFocus={e => e.currentTarget.select()}
        className="w-full text-sm border border-gray-200 rounded-xl p-3 mb-4 bg-warm-white"
      />
      <button onClick={onClose} className="w-full py-3 rounded-xl border border-gray-200 text-gray-600 font-medium text-sm">
        Done
      </button>
    </Modal>
  );
}

/**
 * "Copy reminder" for an overdue invoice: puts a short, polite payment
 * reminder (client's first name, invoice number, amount, due date and the
 * client's invoice link) on the clipboard for the chef to paste themselves.
 * Nothing is sent. Where the clipboard isn't available it opens a dialog
 * with the text to select instead. Render `dialog` somewhere on the page.
 */
export function useCopyReminder(): { copyReminder: (invoiceId: number) => Promise<void>; dialog: ReactNode } {
  const { show } = useToast();
  const [manual, setManual] = useState<string | null>(null);
  const busy = useRef(false);

  const copyReminder = useCallback(async (invoiceId: number) => {
    if (busy.current) return;
    busy.current = true;
    try {
      let text: string;
      try {
        text = await loadReminder(invoiceId);
      } catch (err) {
        show(`Could not make the reminder: ${errorMessage(err)}`, 'error');
        return;
      }
      try {
        if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
        await navigator.clipboard.writeText(text);
        show('Reminder copied. Paste it into your email or text. Nothing was sent.', 'success');
      } catch {
        setManual(text);
      }
    } finally {
      busy.current = false;
    }
  }, [show]);

  const dialog = manual !== null ? <ReminderTextDialog text={manual} onClose={() => setManual(null)} /> : null;
  return { copyReminder, dialog };
}
