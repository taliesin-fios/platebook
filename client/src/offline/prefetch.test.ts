// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { connectionAllowsPrefetch, prefetchUpcoming, sessionsToPrefetch, type PrefetchDeps } from './prefetch';
import { MAX_PREFETCHED, PREFETCH_EVERY_MS, SnapshotStore, memoryBackend } from './snapshotStore';
import type { GroceryItem, SessionDetail, SessionListItem } from '../types';

const row = (id: number, session_date: string | null, over: Partial<SessionListItem> = {}): SessionListItem => ({
  client_name: `Client ${id}`, client_email: `c${id}@example.test`, client_allergens: null, dish_count: 1,
  gross_margin: 0, margin_pct: 0, id, account_id: 7, client_id: 3, session_date, session_time: '17:00',
  serving_size: 4, session_window_hours: 4, status: 'Confirmed', service_fee: 0, ingredient_cost: 0,
  chef_notes: null, template_name: null, completed_at: null, created_at: '2026-12-01 10:00:00',
  pdf_emailed_at: null, repeat_every_weeks: null, repeat_of: null, client_reminder_sent_at: null,
  chef_reminder_sent_at: null, pdf_email_failed_at: null, miles_driven: null, meals_served: null,
  prepared_at_home: null, ...over,
});

const detailFor = (id: number): SessionDetail => ({
  ...row(id, '2026-12-31'), client_allergens: [], household_type: null, client_serving_size: 4,
  dishes: [], gross_margin: 0, margin_pct: 0,
} as unknown as SessionDetail);

const groceryFor = (id: number): GroceryItem[] => [
  { id: 1, session_id: id, ingredient_name: 'carrots', total_quantity: '2 cups', store_section: 'Produce', source_dishes: [], is_checked: 0 },
];

// Noon on Dec 30 UTC: Dec 30 in Los Angeles and in Auckland it's already Dec 31.
const NOW = Date.UTC(2026, 11, 30, 12);

function setup(opts: { failDetail?: number[]; failGrocery?: number[]; saveData?: boolean; onLine?: boolean } = {}) {
  const backend = memoryBackend();
  let now = NOW;
  const store = new SnapshotStore(backend, () => now);
  const requests: string[] = [];
  const nav = { onLine: opts.onLine ?? true, connection: { saveData: opts.saveData ?? false } };
  const deps: PrefetchDeps = {
    store,
    nav,
    now: () => now,
    attempts: new Map(),
    getJson: async <T,>(url: string): Promise<T> => {
      requests.push(url);
      const m = /^\/api\/sessions\/(\d+)(\/grocery)?$/.exec(url);
      if (!m) throw new Error('unexpected');
      const id = Number(m[1]);
      if (m[2]) {
        if (opts.failGrocery?.includes(id)) throw new Error('Request failed: 500');
        return { items: groceryFor(id), session_id: String(id) } as T;
      }
      if (opts.failDetail?.includes(id)) throw new TypeError('Failed to fetch');
      return detailFor(id) as T;
    },
  };
  return { store, backend, deps, requests, nav, tick: (ms: number) => { now += ms; } };
}

const UPCOMING = [
  row(1, '2026-12-30', { session_time: '18:00' }),
  row(2, '2026-12-30', { session_time: '09:00' }),
  row(3, '2026-12-31'),
  row(4, '2027-01-01'),
  row(5, null),
  row(6, '2026-12-31', { status: 'Cancelled' }),
];

describe('which sessions are saved ahead', () => {
  it('today’s and tomorrow’s, soonest first, not cancelled or completed, at most a few', () => {
    expect(sessionsToPrefetch(UPCOMING, ['2026-12-30', '2026-12-31'])).toEqual([2, 1, 3]);
    const many = Array.from({ length: 9 }, (_, i) => row(i + 1, '2026-12-30', { session_time: `0${i}:00` }));
    expect(sessionsToPrefetch(many, ['2026-12-30'])).toHaveLength(MAX_PREFETCHED);
    expect(sessionsToPrefetch([row(1, '2026-12-30', { status: 'Completed' })], ['2026-12-30'])).toEqual([]);
  });

  it('only online, and never when the browser asks to save data', () => {
    expect(connectionAllowsPrefetch({ onLine: true })).toBe(true);
    expect(connectionAllowsPrefetch({ onLine: true, connection: { saveData: false } })).toBe(true);
    expect(connectionAllowsPrefetch({ onLine: true, connection: { saveData: true } })).toBe(false);
    expect(connectionAllowsPrefetch({ onLine: false })).toBe(false);
    expect(connectionAllowsPrefetch(undefined)).toBe(false);
  });
});

describe('prefetchUpcoming', () => {
  it('saves today’s and tomorrow’s sessions with their grocery lists, by GET only', async () => {
    const { deps, store, requests } = setup();
    const saved = await prefetchUpcoming({ accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' }, deps);
    expect(saved).toEqual([2, 1, 3]);
    expect(requests).toEqual([
      '/api/sessions/2', '/api/sessions/2/grocery', '/api/sessions/1', '/api/sessions/1/grocery',
      '/api/sessions/3', '/api/sessions/3/grocery',
    ]);
    const list = await store.listForOffline();
    expect(list.map(s => s.sessionId).sort()).toEqual([1, 2, 3]);
    expect(list.every(s => s.prefetched && s.grocery?.length === 1)).toBe(true);
    expect(JSON.stringify(list)).not.toContain('@example.test');
  });

  it('goes by the account’s time zone when it has one', async () => {
    const { deps } = setup();
    // In Auckland it's already Dec 31: today and tomorrow are the 31st and Jan 1.
    expect(await prefetchUpcoming({ accountId: 7, upcoming: UPCOMING, timeZone: 'Pacific/Auckland' }, deps)).toEqual([3, 4]);
  });

  it('asks for each session at most once an hour', async () => {
    const { deps, requests, tick } = setup();
    const input = { accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' };
    await prefetchUpcoming(input, deps);
    const first = requests.length;
    tick(PREFETCH_EVERY_MS - 1);
    expect(await prefetchUpcoming(input, deps)).toEqual([]);
    expect(requests.length).toBe(first);
    tick(1);
    expect(await prefetchUpcoming(input, deps)).toEqual([2, 1, 3]);
  });

  it('two runs at once (the Dashboard re-rendering) fetch each session once', async () => {
    const { deps, requests } = setup();
    const input = { accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' };
    await Promise.all([prefetchUpcoming(input, deps), prefetchUpcoming(input, deps)]);
    expect(requests.filter(u => u === '/api/sessions/2')).toHaveLength(1);
  });

  it('a session that fails to load is skipped and not asked for again within the hour', async () => {
    const { deps, requests, tick } = setup({ failDetail: [2], failGrocery: [1] });
    const input = { accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' };
    expect(await prefetchUpcoming(input, deps)).toEqual([1, 3]);
    // Session 1's list failed: its details are still saved, without a list.
    expect((await deps.store.dueForPrefetch(7, [1, 2, 3]))).toEqual([2]);
    tick(60_000);
    const before = requests.length;
    await prefetchUpcoming(input, deps);
    expect(requests.length).toBe(before);
  });

  it('does nothing offline or on Save-Data', async () => {
    for (const opts of [{ onLine: false }, { saveData: true }]) {
      const { deps, requests } = setup(opts);
      expect(await prefetchUpcoming({ accountId: 7, upcoming: UPCOMING }, deps)).toEqual([]);
      expect(requests).toEqual([]);
    }
  });

  it('stops when the connection drops partway', async () => {
    const { deps, nav, requests } = setup();
    const getJson = deps.getJson;
    deps.getJson = async <T,>(url: string) => {
      const r = await getJson<T>(url);
      if (url.endsWith('/grocery')) nav.onLine = false;
      return r;
    };
    expect(await prefetchUpcoming({ accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' }, deps)).toEqual([2]);
    expect(requests).toHaveLength(2);
  });

  it('keeps nothing fetched after a sign-out', async () => {
    const { deps, store, backend } = setup();
    const getJson = deps.getJson;
    deps.getJson = async <T,>(url: string) => {
      const r = await getJson<T>(url);
      if (url === '/api/sessions/2/grocery') await store.clearAll();
      return r;
    };
    expect(await prefetchUpcoming({ accountId: 7, upcoming: UPCOMING, timeZone: 'America/Los_Angeles' }, deps)).toEqual([]);
    expect(backend.rows.size).toBe(0);
  });

  it('never throws, and demo copies expire at the reset', async () => {
    const { deps, store, tick } = setup();
    await prefetchUpcoming({ accountId: 7, upcoming: [row(1, '2026-12-30')], timeZone: 'America/Los_Angeles', demoResetAt: '2026-12-30 13:00:00' }, deps);
    expect(await store.get(7, 1)).not.toBeNull();
    tick(60 * 60 * 1000);
    expect(await store.get(7, 1)).toBeNull();
    deps.store = { ...deps.store, dueForPrefetch: () => Promise.reject(new Error('boom')), savePrefetched: store.savePrefetched.bind(store), clearCount: 0 };
    await expect(prefetchUpcoming({ accountId: 7, upcoming: [row(1, '2026-12-30')], timeZone: 'America/Los_Angeles' }, deps)).resolves.toEqual([]);
  });
});
