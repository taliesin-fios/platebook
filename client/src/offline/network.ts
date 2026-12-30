// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * True for a request that never reached the server (no signal, Wi-Fi off,
 * server unreachable): `fetch` rejects with a TypeError then. An HTTP error
 * (a 404, a 500) is a normal `Error` from `apiCall` and is not offline.
 */
export const isNetworkError = (err: unknown): boolean => err instanceof TypeError;

/** Statuses a proxy sends when the server behind it can't be reached. */
export const isUnreachableStatus = (status: number): boolean => status === 502 || status === 503 || status === 504;

const subscribe = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

/** Whether the browser thinks it has a connection (true on the server render). */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true);
}

/**
 * How long to wait before asking the server again, after `failedChecks`
 * checks in a row couldn't reach it while the browser thinks it's online
 * (a deploy's 502s, Wi-Fi with no internet): 15 s, 30 s, then every 60 s.
 */
export const RETRY_DELAYS_MS = [15_000, 30_000, 60_000] as const;
export function retryDelayMs(failedChecks: number): number {
  const i = Math.min(Math.max(failedChecks, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[i];
}

/**
 * When to ask the server again while a saved copy is on screen: `'now'` when
 * the browser has just come back online, else after a delay (ms) while it
 * thinks it is online, else `null` (offline, or nothing to re-check: wait for
 * the connection).
 */
export function recheckPlan(active: boolean, online: boolean, wasOnline: boolean, failedChecks: number): 'now' | number | null {
  if (!active || !online) return null;
  if (!wasOnline) return 'now';
  return retryDelayMs(failedChecks);
}

/**
 * While `active` (a saved copy is on screen because the server couldn't be
 * reached), calls `recheck` when the browser comes back online, and, while it
 * thinks it is online, after `retryDelayMs(failedChecks)`. It never re-checks
 * in a loop, so a server that answers 502 isn't hammered and the saved copy
 * stays on screen. `recheck` must be stable (`useCallback`).
 *
 * The comeback is read from `useOnline`'s state, not from an `online` event
 * listener of this effect's own: the state change re-runs the effect during
 * that event, which would remove such a listener before it ran.
 */
export function useRecheckWhileUnreachable(active: boolean, failedChecks: number, recheck: () => void): void {
  const online = useOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    const plan = recheckPlan(active, online, wasOnline.current, failedChecks);
    wasOnline.current = online;
    if (plan === null) return;
    if (plan === 'now') {
      recheck();
      return;
    }
    const timer = window.setTimeout(recheck, plan);
    return () => window.clearTimeout(timer);
  }, [active, failedChecks, online, recheck]);
}
