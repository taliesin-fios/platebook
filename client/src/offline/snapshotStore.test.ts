// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  MAX_PREFETCHED, MAX_SNAPSHOTS, PREFETCH_EVERY_MS, SNAPSHOT_TTL_MS, SNAPSHOT_VERSION, SnapshotStore, isGroceryFor,
  isPrefetchDue, memoryBackend, snapshotsToDrop, toGroceryItems, toSessionData, type SessionSnapshot,
} from './snapshotStore';
import type { GroceryItem, SessionDetail } from '../types';

const detail = (id: number, over: Partial<SessionDetail> = {}): SessionDetail => ({
  id, account_id: 7, client_id: 3,
  client_name: 'Rivera Household', client_email: 'rivera@example.test', client_allergens: ['Peanuts'],
  household_type: 'Family', client_serving_size: 4,
  dishes: [{
    session_dish_id: 1, sort_order: 0, total_time: 60, id: 11, account_id: 7, name: 'Harvest Stew',
    category: 'Soup', session_fit: 'Great', prep_time_min: 20, cook_time_min: 40, servings_base: 4,
    hold_quality: 5, reheat_quality: 5, key_overlap_ingredients: [], chef_notes: 'Recipe secret',
    raw_instructions: 'Chop everything', import_source: 'https://example.test/stew', is_active: 1,
    created_at: '2026-12-01 10:00:00',
  }],
  gross_margin: 225, margin_pct: 75,
  session_date: '2026-12-31', session_time: '17:00', serving_size: 4, session_window_hours: 4,
  status: 'Confirmed', service_fee: 300, ingredient_cost: 75, chef_notes: 'Gate code 1234',
  template_name: null, completed_at: null, created_at: '2026-12-01 10:00:00', pdf_emailed_at: null,
  repeat_every_weeks: null, repeat_of: null, client_reminder_sent_at: null, chef_reminder_sent_at: null,
  pdf_email_failed_at: null, miles_driven: 12, meals_served: null, prepared_at_home: null,
  ...over,
});

const grocery: GroceryItem[] = [
  { id: 1, session_id: 5, ingredient_name: 'carrots', total_quantity: '2 cups', store_section: 'Produce', source_dishes: ['Harvest Stew'], is_checked: 0 },
  { id: 2, session_id: 5, ingredient_name: 'stock', total_quantity: '1 qt', store_section: 'Pantry & Dry Goods', source_dishes: ['Harvest Stew'], is_checked: 1 },
];

const T0 = Date.UTC(2026, 11, 30, 18);
function setup() {
  const backend = memoryBackend();
  let now = T0;
  const store = new SnapshotStore(backend, () => now);
  return { backend, store, tick: (ms: number) => { now += ms; }, now: () => now };
}

describe('what a snapshot keeps', () => {
  it('only the fields the session page shows: no client email, costs or recipe text', () => {
    const data = toSessionData(detail(5));
    expect(data).toEqual({
      id: 5, client_name: 'Rivera Household', session_date: '2026-12-31', session_time: '17:00',
      session_window_hours: 4, serving_size: 4, status: 'Confirmed', chef_notes: 'Gate code 1234',
      dishes: [{ id: 11, name: 'Harvest Stew', category: 'Soup', prep_time_min: 20, cook_time_min: 40, session_fit: 'Great' }],
    });
    const json = JSON.stringify(data);
    for (const hidden of ['rivera@example.test', 'Recipe secret', 'Chop everything', 'example.test/stew', 'Peanuts']) {
      expect(json).not.toContain(hidden);
    }
  });

  it('grocery lines as the list shows them', () => {
    expect(toGroceryItems(grocery)).toEqual([
      { ingredient_name: 'carrots', total_quantity: '2 cups', store_section: 'Produce', source_dishes: ['Harvest Stew'], is_checked: 0 },
      { ingredient_name: 'stock', total_quantity: '1 qt', store_section: 'Pantry & Dry Goods', source_dishes: ['Harvest Stew'], is_checked: 1 },
    ]);
  });
});

describe('SnapshotStore', () => {
  it('saves a session, then its grocery list, and reads them back', async () => {
    const { store, tick } = setup();
    await store.saveSession(7, detail(5));
    tick(60_000);
    await store.saveGrocery(7, 5, grocery);
    const s = await store.get(7, 5);
    expect(s?.session.client_name).toBe('Rivera Household');
    expect(s?.savedAt).toBe(T0);
    expect(s?.grocerySavedAt).toBe(T0 + 60_000);
    expect(s?.grocery?.map(i => i.ingredient_name)).toEqual(['carrots', 'stock']);
    expect(s?.version).toBe(SNAPSHOT_VERSION);
    // Seeing the session again keeps the grocery list saved earlier.
    tick(60_000);
    await store.saveSession(7, detail(5, { chef_notes: 'New gate code' }));
    const again = await store.get(7, 5);
    expect(again?.session.chef_notes).toBe('New gate code');
    expect(again?.grocery).toHaveLength(2);
  });

  it('keeps no grocery list for a session it has no details for', async () => {
    const { store, backend } = setup();
    await store.saveGrocery(7, 5, grocery);
    expect(backend.rows.size).toBe(0);
  });

  it(`keeps only the last ${MAX_SNAPSHOTS} sessions opened`, async () => {
    const { store, tick, backend } = setup();
    for (const id of [1, 2, 3, 4]) {
      await store.saveSession(7, detail(id));
      tick(1000);
    }
    expect(backend.rows.size).toBe(MAX_SNAPSHOTS);
    expect(await store.get(7, 1)).toBeNull();
    // Opening session 2's grocery list makes it recent again: 3 goes next.
    await store.saveGrocery(7, 2, grocery);
    tick(1000);
    await store.saveSession(7, detail(5));
    expect((await store.listForOffline()).map(s => s.sessionId)).toEqual([5, 2, 4]);
  });

  it('forgets a snapshot two weeks after it was saved', async () => {
    const { store, tick, backend } = setup();
    await store.saveSession(7, detail(5));
    tick(SNAPSHOT_TTL_MS - 1);
    expect(await store.get(7, 5)).not.toBeNull();
    tick(1);
    expect(await store.get(7, 5)).toBeNull();
    expect(backend.rows.size).toBe(0);
  });

  it('on the demo account, forgets it at the next reset', async () => {
    const { store, tick } = setup();
    await store.saveSession(7, detail(5), { demoResetAt: '2026-12-30 20:00:00' });
    tick(2 * 60 * 60 * 1000 - 1);
    expect(await store.get(7, 5)).not.toBeNull();
    tick(1);
    expect(await store.get(7, 5)).toBeNull();
  });

  it('clears everything on sign-out', async () => {
    const { store, backend } = setup();
    await store.saveSession(7, detail(5));
    await store.saveGrocery(7, 5, grocery);
    await store.clearAll();
    expect(backend.rows.size).toBe(0);
    expect(await store.listForOffline()).toEqual([]);
  });

  it('a save in flight never outlives the clear that follows it', async () => {
    const { store, backend } = setup();
    const saving = store.saveSession(7, detail(5));
    const clearing = store.clearAll();
    await Promise.all([saving, clearing]);
    expect(backend.rows.size).toBe(0);
  });

  it('deletes other accounts’ snapshots when an account signs in', async () => {
    const { store, backend } = setup();
    await store.saveSession(7, detail(5));
    await store.saveSession(8, detail(6, { account_id: 8 }));
    await store.forgetOtherAccounts(8);
    expect([...backend.rows.keys()]).toEqual(['8:6']);
    expect(await store.get(7, 5)).toBeNull();
  });

  it('offline, offers only the most recent account’s sessions', async () => {
    const { store, tick } = setup();
    await store.saveSession(7, detail(5));
    tick(1000);
    await store.saveSession(8, detail(6, { account_id: 8 }));
    expect((await store.listForOffline()).map(s => s.key)).toEqual(['8:6']);
    expect(await store.getForOffline(5)).toBeNull();
    expect((await store.getForOffline(6))?.accountId).toBe(8);
  });

  it('drops copies saved in an older format', () => {
    const old = { key: '7:5', version: SNAPSHOT_VERSION - 1, accountId: 7, sessionId: 5, savedAt: T0, grocerySavedAt: null, expiresAt: T0 + 1000 } as SessionSnapshot;
    expect(snapshotsToDrop([old], T0)).toEqual(['7:5']);
  });

  it('keeps working (and keeps nothing) when storage fails', async () => {
    const failing = { all: () => Promise.reject(new Error('quota')), put: () => Promise.reject(new Error('quota')), remove: () => Promise.reject(new Error('x')), clear: () => Promise.reject(new Error('x')) };
    const store = new SnapshotStore(failing);
    await expect(store.saveSession(7, detail(5))).resolves.toBeUndefined();
    await expect(store.get(7, 5)).resolves.toBeNull();
    await expect(store.listForOffline()).resolves.toEqual([]);
    await expect(store.clearAll()).resolves.toBeUndefined();
  });
});

describe('which session a grocery list on screen belongs to', () => {
  it('saves it only as the session it was loaded for', () => {
    expect(isGroceryFor(5, 5)).toBe(true);
    // Moved from session 5 to its clone, 9: 5's list is not 9's.
    expect(isGroceryFor(5, 9)).toBe(false);
    // Nothing loaded yet.
    expect(isGroceryFor(null, 5)).toBe(false);
  });
});

describe('sessions saved ahead (from the Dashboard)', () => {
  it('saves the session and its grocery list at once, marked as saved ahead, with the same fields', async () => {
    const { store } = setup();
    await store.savePrefetched(7, detail(5), grocery);
    const s = await store.get(7, 5);
    expect(s?.prefetched).toBe(true);
    expect(s?.prefetchedAt).toBe(T0);
    expect(s?.savedAt).toBe(T0);
    expect(s?.grocerySavedAt).toBe(T0);
    expect(s?.expiresAt).toBe(T0 + SNAPSHOT_TTL_MS);
    expect(s?.session).toEqual(toSessionData(detail(5)));
    expect(s?.grocery).toEqual(toGroceryItems(grocery));
    expect(JSON.stringify(s)).not.toContain('rivera@example.test');
  });

  it('without a grocery list, keeps the details (and any list saved before)', async () => {
    const { store, tick } = setup();
    await store.savePrefetched(7, detail(5), null);
    expect((await store.get(7, 5))?.grocery).toBeNull();
    await store.savePrefetched(7, detail(6), grocery);
    tick(PREFETCH_EVERY_MS);
    await store.savePrefetched(7, detail(6, { chef_notes: 'Newer' }), null);
    const six = await store.get(7, 6);
    expect(six?.session.chef_notes).toBe('Newer');
    expect(six?.grocery).toHaveLength(2);
    expect(six?.grocerySavedAt).toBe(T0);
  });

  it(`keeps at most ${MAX_PREFETCHED}, in their own quota: never pushing out a session the chef opened`, async () => {
    const { store, tick, backend } = setup();
    for (const id of [1, 2, 3]) {
      await store.saveSession(7, detail(id));
      tick(1000);
    }
    for (const id of [11, 12, 13, 14, 15]) {
      await store.savePrefetched(7, detail(id), grocery);
      tick(1000);
    }
    const keys = [...backend.rows.keys()].sort();
    expect(keys).toEqual(['7:1', '7:12', '7:13', '7:14', '7:15', '7:2', '7:3']);
    expect(backend.rows.size).toBe(MAX_SNAPSHOTS + MAX_PREFETCHED);
    // And opened sessions never push out ones saved ahead either.
    await store.saveSession(7, detail(4));
    expect(await store.get(7, 1)).toBeNull();
    expect(await store.get(7, 12)).not.toBeNull();
  });

  it('opening a session saved ahead makes it an opened copy (it then counts as opened)', async () => {
    const { store, tick } = setup();
    await store.savePrefetched(7, detail(5), grocery);
    tick(1000);
    await store.saveSession(7, detail(5));
    const s = await store.get(7, 5);
    expect(s?.prefetched).toBe(false);
    expect(s?.openedAt).toBe(T0 + 1000);
    // Its grocery list, saved ahead, is kept.
    expect(s?.grocery).toHaveLength(2);
  });

  it('refreshing an opened session ahead keeps it opened and in its place in the opened quota', async () => {
    const { store, tick } = setup();
    await store.saveSession(7, detail(1));
    tick(1000);
    await store.saveSession(7, detail(2));
    tick(1000);
    await store.saveSession(7, detail(3));
    tick(PREFETCH_EVERY_MS);
    // The Dashboard refreshes session 1 (the oldest opened): still opened, still oldest.
    await store.savePrefetched(7, detail(1, { chef_notes: 'Fresh' }), grocery);
    const one = await store.get(7, 1);
    expect(one?.prefetched).toBe(false);
    expect(one?.session.chef_notes).toBe('Fresh');
    expect(one?.openedAt).toBe(T0);
    tick(1000);
    await store.saveSession(7, detail(4));
    expect(await store.get(7, 1)).toBeNull();
    expect(await store.get(7, 2)).not.toBeNull();
  });

  it('expires like any copy: two weeks, or the demo account’s next reset', async () => {
    const { store, tick } = setup();
    await store.savePrefetched(7, detail(5), grocery);
    await store.savePrefetched(7, detail(6), grocery, { demoResetAt: '2026-12-30 20:00:00' });
    tick(2 * 60 * 60 * 1000);
    expect(await store.get(7, 6)).toBeNull();
    tick(SNAPSHOT_TTL_MS - 2 * 60 * 60 * 1000 - 1);
    expect(await store.get(7, 5)).not.toBeNull();
    tick(1);
    expect(await store.get(7, 5)).toBeNull();
  });

  it('is cleared on sign-out, and a save that started before the sign-out is not kept', async () => {
    const { store, backend } = setup();
    await store.savePrefetched(7, detail(5), grocery);
    const startedAt = store.clearCount;
    await store.clearAll();
    expect(backend.rows.size).toBe(0);
    // A fetch that finished after the sign-out.
    await store.savePrefetched(7, detail(6), grocery, { clearCount: startedAt });
    expect(backend.rows.size).toBe(0);
    // After it, a new run saves as usual.
    await store.savePrefetched(7, detail(6), grocery, { clearCount: store.clearCount });
    expect(backend.rows.size).toBe(1);
  });

  it('is offered offline with the sessions the chef opened', async () => {
    const { store, tick } = setup();
    await store.saveSession(7, detail(1));
    tick(1000);
    await store.savePrefetched(7, detail(5), grocery);
    expect((await store.listForOffline()).map(s => [s.sessionId, !!s.prefetched])).toEqual([[5, true], [1, false]]);
    expect((await store.getForOffline(5))?.grocery).toHaveLength(2);
  });
});

describe('throttling what is saved ahead', () => {
  const base = { key: '7:5', version: SNAPSHOT_VERSION, accountId: 7, sessionId: 5, savedAt: T0, grocerySavedAt: null, expiresAt: T0 + SNAPSHOT_TTL_MS } as SessionSnapshot;

  it('is due with no copy, and again an hour after the last save (by the chef or the Dashboard)', () => {
    expect(isPrefetchDue(undefined, T0)).toBe(true);
    expect(isPrefetchDue(base, T0 + PREFETCH_EVERY_MS - 1)).toBe(false);
    expect(isPrefetchDue(base, T0 + PREFETCH_EVERY_MS)).toBe(true);
    // Opening the grocery list counts as a save.
    expect(isPrefetchDue({ ...base, grocerySavedAt: T0 + 10_000 }, T0 + PREFETCH_EVERY_MS)).toBe(false);
    expect(isPrefetchDue({ ...base, prefetchedAt: T0 + 10_000 }, T0 + PREFETCH_EVERY_MS)).toBe(false);
  });

  it('dueForPrefetch lists the sessions not saved in the last hour', async () => {
    const { store, tick } = setup();
    await store.savePrefetched(7, detail(5), grocery);
    await store.saveSession(7, detail(6));
    expect(await store.dueForPrefetch(7, [5, 6, 7])).toEqual([7]);
    tick(PREFETCH_EVERY_MS);
    expect(await store.dueForPrefetch(7, [5, 6, 7])).toEqual([5, 6, 7]);
    // Another account's copies never count (asking for one deletes them, as its sign-in does).
    expect(await store.dueForPrefetch(8, [5])).toEqual([5]);
  });
});
