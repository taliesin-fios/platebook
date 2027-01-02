// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { format, isSameDay } from 'date-fns';

/** "3:42 PM" today, "3:42 PM on Mon, Dec 28" another day (the device's clock). */
export function lastSawLabel(savedAt: number, now: number = Date.now()): string {
  const saved = new Date(savedAt);
  const time = format(saved, 'h:mm a');
  return isSameDay(saved, new Date(now)) ? time : `${time} on ${format(saved, 'EEE, MMM d')}`;
}

interface OfflineBannerProps {
  /** When the copy on screen was saved (ms since the epoch). */
  savedAt: number;
  /** What can't be done until the connection is back. */
  detail?: string;
  now?: number;
  /** Ask the server again now (else the app re-checks by itself). */
  onRetry?: () => void;
  /** A copy saved ahead from the Dashboard, never opened here: "saved", not "last saw". */
  savedAhead?: boolean;
}

/** The strip above a saved copy of a page, shown while offline. */
export default function OfflineBanner({ savedAt, detail = 'It’s read-only until you’re back online.', now, onRetry, savedAhead = false }: OfflineBannerProps) {
  return (
    <div className="offline-banner flex flex-wrap items-center gap-x-3 gap-y-1 bg-amber/15 border-b border-amber text-olive px-4 py-2 text-xs sm:text-sm">
      <span role="status" className="flex-1 min-w-0">
        <strong className="font-semibold">
          {savedAhead
            ? `Offline — showing the copy saved ahead at ${lastSawLabel(savedAt, now)}.`
            : `Offline — showing what you last saw at ${lastSawLabel(savedAt, now)}.`}
        </strong>{' '}
        {detail}
      </span>
      {onRetry && <TryAgainButton onRetry={onRetry} />}
    </div>
  );
}

/** Checks the connection again now. */
export function TryAgainButton({ onRetry }: { onRetry: () => void }) {
  return (
    <button type="button" onClick={onRetry}
      className="shrink-0 rounded-lg border border-amber bg-white/60 px-3 py-1 font-semibold text-olive hover:bg-white"
      style={{ minHeight: 'auto' }}>
      Try again
    </button>
  );
}
