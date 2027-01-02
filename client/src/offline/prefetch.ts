// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Saving upcoming sessions for offline ahead of time: when the Dashboard
 * loads with a connection, today's and tomorrow's sessions (and their grocery
 * lists) are saved on this device, so a chef heading to a client's kitchen
 * has them with no signal even if they never opened them.
 *
 * Same copies as opening a session (`snapshotStore.ts`: same fields, same
 * expiry, cleared on sign-out), with their own quota (`MAX_PREFETCHED`) so
 * they never push out sessions the chef opened. Throttled: a session is
 * fetched again at most once per `PREFETCH_EVERY_MS`, and nothing is fetched
 * offline or when the browser asks to save data (Save-Data). Only GET
 * requests: nothing on the server changes (a session with no stored grocery
 * list gets the one the server works out on the fly, which it doesn't store).
 */
import { apiCall } from '../hooks/useApi';
import type { GroceryItem, SessionDetail, SessionListItem } from '../types';
import { zonedDateStrOffset } from '../utils/dateUtils';
import { MAX_PREFETCHED, PREFETCH_EVERY_MS, snapshotKey, snapshots, type SnapshotStore } from './snapshotStore';

/** The days saved ahead: today and tomorrow. */
export const PREFETCH_DAYS = 2;

/**
 * The upcoming sessions to save ahead: those dated on one of `dates`, not
 * cancelled or completed, soonest first, at most `max`.
 */
export function sessionsToPrefetch(upcoming: readonly SessionListItem[], dates: readonly string[], max = MAX_PREFETCHED): number[] {
  return upcoming
    .filter(s => !!s.session_date && dates.includes(s.session_date.slice(0, 10))
      && s.status !== 'Cancelled' && s.status !== 'Completed')
    .sort((a, b) => (a.session_date ?? '').localeCompare(b.session_date ?? '')
      || (a.session_time ?? '').localeCompare(b.session_time ?? '')
      || a.id - b.id)
    .slice(0, Math.max(0, max))
    .map(s => s.id);
}

/** What the prefetch reads of `navigator` (`connection` is Chromium's Network Information API). */
export interface ConnectionInfo {
  onLine: boolean;
  connection?: { saveData?: boolean } | null;
}

/**
 * Whether to fetch ahead now: online, and the browser hasn't asked for less
 * data (Save-Data). The web has no reliable "metered connection" signal, so
 * mobile data alone doesn't stop it (a few small requests, at most hourly).
 */
export function connectionAllowsPrefetch(nav: ConnectionInfo | undefined): boolean {
  if (!nav || !nav.onLine) return false;
  return !nav.connection?.saveData;
}

export interface PrefetchInput {
  accountId: number;
  upcoming: readonly SessionListItem[];
  /** The account's IANA time zone (`settings.timezone`); else the device's date. */
  timeZone?: string | null;
  /** On the demo account: its next reset, when the copies expire. */
  demoResetAt?: string | null;
}

export interface PrefetchDeps {
  store: Pick<SnapshotStore, 'dueForPrefetch' | 'savePrefetched' | 'clearCount'>;
  /** GETs JSON; throws on a network error or a non-2xx answer. */
  getJson: <T>(url: string) => Promise<T>;
  nav?: ConnectionInfo;
  now?: () => number;
  /**
   * When each session (`accountId:sessionId`) was last tried in this page,
   * so one that failed to load isn't asked for again on every Dashboard visit.
   */
  attempts: Map<string, number>;
}

/**
 * Saves today's and tomorrow's sessions ahead; resolves with the ids saved.
 * Best effort: never throws, and a session whose details don't load is
 * skipped (its grocery list failing still saves the details).
 */
export async function prefetchUpcoming(input: PrefetchInput, deps: PrefetchDeps): Promise<number[]> {
  const saved: number[] = [];
  try {
    const now = deps.now ?? Date.now;
    if (!connectionAllowsPrefetch(deps.nav)) return saved;
    const today = new Date(now());
    const dates = Array.from({ length: PREFETCH_DAYS }, (_, i) => zonedDateStrOffset(input.timeZone, i, today));
    const candidates = sessionsToPrefetch(input.upcoming, dates);
    if (!candidates.length) return saved;
    // A sign-out while this runs must win: nothing saved after its clear.
    const clears = deps.store.clearCount;
    const due = (await deps.store.dueForPrefetch(input.accountId, candidates)).filter(id => {
      const tried = deps.attempts.get(snapshotKey(input.accountId, id));
      return tried === undefined || now() - tried >= PREFETCH_EVERY_MS;
    });
    // Claimed before any request, so a second run (the Dashboard re-rendering) skips them.
    for (const id of due) deps.attempts.set(snapshotKey(input.accountId, id), now());
    for (const id of due) {
      if (!connectionAllowsPrefetch(deps.nav) || deps.store.clearCount !== clears) break;
      let detail: SessionDetail;
      try {
        detail = await deps.getJson<SessionDetail>(`/api/sessions/${id}`);
      } catch {
        continue;
      }
      let items: GroceryItem[] | null = null;
      try {
        const list = await deps.getJson<{ items?: GroceryItem[] }>(`/api/sessions/${id}/grocery`);
        items = Array.isArray(list.items) ? list.items : null;
      } catch {
        items = null;
      }
      if (deps.store.clearCount !== clears) break;
      await deps.store.savePrefetched(input.accountId, detail, items, { demoResetAt: input.demoResetAt, clearCount: clears });
      saved.push(id);
    }
  } catch {
    // Best effort: the Dashboard works the same without it.
  }
  return saved;
}

const pageAttempts = new Map<string, number>();

/** The app's prefetch: the real store, the server, this browser's connection. */
export function prefetchUpcomingSessions(input: PrefetchInput): Promise<number[]> {
  return prefetchUpcoming(input, {
    store: snapshots,
    getJson: <T,>(url: string) => apiCall<T>(url),
    nav: typeof navigator === 'undefined' ? undefined : (navigator as Navigator & ConnectionInfo),
    attempts: pageAttempts,
  });
}
