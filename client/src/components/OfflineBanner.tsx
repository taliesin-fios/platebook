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
}

/** The strip above a saved copy of a page, shown while offline. */
export default function OfflineBanner({ savedAt, detail = 'It’s read-only until you’re back online.', now }: OfflineBannerProps) {
  return (
    <div role="status" className="offline-banner bg-amber/15 border-b border-amber text-olive px-4 py-2 text-xs sm:text-sm">
      <strong className="font-semibold">Offline — showing what you last saw at {lastSawLabel(savedAt, now)}.</strong>{' '}
      {detail}
    </div>
  );
}
