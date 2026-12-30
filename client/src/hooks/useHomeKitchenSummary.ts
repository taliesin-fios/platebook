// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useState } from 'react';
import type { HomeKitchenSummary, Id } from '../types';

/**
 * GET /api/home-kitchen/summary while `enabled`: meals on `date` (today on
 * the account's clock when left out) and in its Monday-to-Sunday week, less
 * `excludeSession`, and the year's sales. `null` while off, loading or
 * failed: the limits are a guide, so a failed check shows nothing rather
 * than an error.
 */
export function useHomeKitchenSummary({ enabled, date, excludeSession }: {
  enabled: boolean;
  date?: string;
  excludeSession?: Id | null;
}): HomeKitchenSummary | null {
  const [summary, setSummary] = useState<HomeKitchenSummary | null>(null);

  useEffect(() => {
    if (!enabled) { setSummary(null); return; }
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (excludeSession != null) params.set('exclude_session', String(excludeSession));
    const query = params.toString();
    let live = true;
    fetch(`/api/home-kitchen/summary${query ? `?${query}` : ''}`)
      .then(r => (r.ok ? r.json() as Promise<HomeKitchenSummary> : null))
      .then(s => { if (live) setSummary(s); })
      .catch(() => { if (live) setSummary(null); });
    return () => { live = false; };
  }, [enabled, date, excludeSession]);

  return summary;
}
