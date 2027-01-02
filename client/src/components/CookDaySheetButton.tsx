// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState } from 'react';
import { isNetworkError } from '../offline/network';
import { downloadServerPdf, pdfFilename } from '../utils/serverPdf';

/**
 * The session page's "Print cook-day sheet": the server renders a one-page
 * PDF for the chef (where, who, allergies and diet, menu, grocery checklist;
 * no fees or costs). It needs a connection: the offline copy keeps the
 * session page, not this PDF, and the service worker never caches `/api`.
 */

export const OFFLINE_MESSAGE = 'You’re offline: the cook-day sheet needs a connection. Your saved copy of this session still opens.';

export interface CookDaySession {
  id: number;
  client_name?: string | null;
  session_date?: string | null;
}

export interface PrintResult {
  ok: boolean;
  message: string;
}

/** Downloads the sheet; resolves with what to tell the chef (never throws). */
export async function printCookDaySheet(
  session: CookDaySession,
  deps: { download?: (url: string, filename: string) => Promise<void>; online?: boolean } = {},
): Promise<PrintResult> {
  const online = deps.online ?? (typeof navigator === 'undefined' || navigator.onLine !== false);
  if (!online) return { ok: false, message: OFFLINE_MESSAGE };
  try {
    await (deps.download ?? downloadServerPdf)(`/api/sessions/${session.id}/cook-day/pdf`, pdfFilename.cookDay(session));
    return { ok: true, message: 'Cook-day sheet ready — open it to print' };
  } catch (err) {
    if (isNetworkError(err)) return { ok: false, message: OFFLINE_MESSAGE };
    const detail = err instanceof Error && err.message ? err.message : '';
    return { ok: false, message: detail ? `The cook-day sheet could not be made: ${detail}` : 'The cook-day sheet could not be made — try again' };
  }
}

export default function CookDaySheetButton({ session, onResult }: {
  session: CookDaySession;
  onResult: (result: PrintResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const print = async () => {
    if (busy) return;
    setBusy(true);
    try {
      onResult(await printCookDaySheet(session));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      onClick={print}
      disabled={busy}
      aria-busy={busy}
      className="w-full min-h-[44px] py-3 rounded-xl border border-gray-200 bg-white text-navy font-semibold text-sm hover:bg-blue-light transition-colors disabled:opacity-60"
    >
      {busy ? 'Making the cook-day sheet…' : 'Print cook-day sheet'}
    </button>
  );
}
