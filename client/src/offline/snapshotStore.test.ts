// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  MAX_SNAPSHOTS, SNAPSHOT_TTL_MS, SNAPSHOT_VERSION, SnapshotStore, isGroceryFor, memoryBackend, snapshotsToDrop,
  toGroceryItems, toSessionData, type SessionSnapshot,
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
