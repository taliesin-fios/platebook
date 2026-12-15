// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState, useEffect, useId, useRef, type ReactNode } from 'react';
import Modal from './Modal';

interface ConfirmModalProps {
  open: boolean;
  title: ReactNode;
  message?: ReactNode;
  confirmLabel?: string;
  confirmClass?: string;
  onConfirm?: () => unknown;
  onCancel?: () => void;
}

// Disabled while pending; Escape or a tap outside cancels; focus is trapped
// in the dialog and goes back to the button that opened it (see Modal).
export default function ConfirmModal({ open, title, message, confirmLabel = 'Delete', confirmClass = 'bg-danger', onConfirm, onCancel }: ConfirmModalProps) {
  const [pending, setPending] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();

  // Reset pending state when modal opens/closes
  useEffect(() => {
    if (!open) setPending(false);
  }, [open]);

  if (!open) return null;

  const handleConfirm = async () => {
    if (pending) return;
    setPending(true);
    try {
      await onConfirm?.();
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal onClose={() => onCancel?.()} locked={pending} labelledBy={titleId} describedBy={message ? messageId : undefined} initialFocus={confirmRef}
      className="sheet-enter" style={{ maxHeight: '60vh' }}>
      <h2 id={titleId} className="font-display text-lg font-semibold text-navy mb-2">{title}</h2>
      {message && <p id={messageId} className="text-sm text-gray-600 mb-6">{message}</p>}
      <div className="flex gap-3">
        <button
          onClick={onCancel}
          disabled={pending}
          className="flex-1 py-3 rounded-xl border border-gray-200 text-gray-600 font-medium text-sm disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          ref={confirmRef}
          onClick={handleConfirm}
          disabled={pending}
          className={`flex-1 py-3 rounded-xl text-white font-medium text-sm ${confirmClass} disabled:opacity-60`}
        >
          {pending ? 'Working…' : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
