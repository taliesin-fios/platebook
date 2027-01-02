// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { paidSummary } from '../utils/invoicePayment';
import { SMALL_TAP } from '../utils/tapTarget';

export interface SavedPayment {
  paid_at: string | null;
  payment_method: string | null;
  payment_note: string | null;
  paid_online: boolean;
}

/**
 * What a paid invoice's banner shows: `recorded` (when and how, with Edit
 * payment unless it was paid online), `no_date` (marked paid before dates
 * were recorded on every path, e.g. created as paid: Profit & Loss leaves it
 * out until a date is added) or nothing.
 */
export function paidBannerState(status: string, payment: SavedPayment): 'recorded' | 'no_date' | null {
  if (status !== 'paid') return null;
  if (payment.paid_at) return 'recorded';
  return payment.paid_online ? null : 'no_date';
}

interface PaidBannerProps {
  status: string;
  payment: SavedPayment;
  /** The account's time zone (UTC if none is set). */
  timeZone: string | null | undefined;
  /** Opens the payment dialog (Edit payment / Add payment date). */
  onEdit: () => void;
}

/** When and how a paid invoice was paid, above its locked details. */
export default function PaidBanner({ status, payment, timeZone, onEdit }: PaidBannerProps) {
  const state = paidBannerState(status, payment);
  if (!state) return null;
  const button = `${SMALL_TAP} shrink-0 text-xs font-semibold text-navy px-3 py-2 rounded-xl border border-gray-200 bg-white hover:bg-blue-light transition-colors`;
  if (state === 'no_date') {
    return (
      <div className="card flex items-center gap-3 border border-amber bg-ivory">
        <div className="flex-1 min-w-0 text-sm">
          <div className="font-semibold text-olive">Paid, date not recorded — not counted in Profit &amp; Loss</div>
          <div className="text-xs text-gray-600">
            Add the day the money came in so Profit &amp; Loss and the accountant export count it.
          </div>
        </div>
        <button type="button" onClick={onEdit} className={button}>Add payment date</button>
      </div>
    );
  }
  return (
    <div className="card flex items-center gap-3 border border-green-200 bg-green-50">
      <div className="flex-1 min-w-0 text-sm">
        <div className="font-semibold text-green-dark">
          ✓ {paidSummary(payment.paid_at, payment.payment_method, timeZone, true)}
        </div>
        {payment.payment_note && (
          <div className="text-xs text-gray-600 break-words">{payment.payment_note}</div>
        )}
        {payment.paid_online && (
          <div className="text-xs text-gray-600">Paid online: the date comes from Stripe.</div>
        )}
      </div>
      {!payment.paid_online && (
        <button type="button" onClick={onEdit} className={button}>Edit payment</button>
      )}
    </div>
  );
}
