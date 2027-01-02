// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Offline copies of the sessions a chef opened, so the session page and its
 * grocery list still open in a kitchen with no signal.
 *
 * Privacy first:
 * - Only what the session page shows is kept (see `toSessionData` /
 *   `toGroceryItems`): no client email, no invoice, no payment links.
 * - Only the signed-in account's sessions, and only the last
 *   `MAX_SNAPSHOTS` opened, plus up to `MAX_PREFETCHED` upcoming ones saved
 *   ahead from the Dashboard (`savePrefetched`, see `prefetch.ts`), each kind
 *   with its own quota so a session saved ahead never pushes out one the chef
 *   opened. Each expires `SNAPSHOT_TTL_MS` after it was saved (on the demo
 *   account, at its next reset, whichever comes first).
 * - Sign-out, a different account signing in, being signed out by the server
 *   and deleting the account all delete every copy (`clearAll` /
 *   `forgetOtherAccounts`).
 *
 * Stored in IndexedDB on this device only; nothing is sent anywhere. Every
 * call is best effort: a browser without IndexedDB (or one that refuses it)
 * simply keeps nothing, and the app works as before.
 */
import type { GroceryItem, SessionDetail, SessionStatus } from '../types';
import { parseUtcTimestamp } from '../utils/dateUtils';

/** Bump when the stored shape changes: older copies are then dropped. */
export const SNAPSHOT_VERSION = 1;
/** The last few sessions opened are kept, no more. */
export const MAX_SNAPSHOTS = 3;
/** Upcoming sessions saved ahead (never opened here): their own, separate quota. */
export const MAX_PREFETCHED = 4;
/** A session saved ahead is fetched again at most this often. */
export const PREFETCH_EVERY_MS = 60 * 60 * 1000;
/** Each copy is deleted two weeks after it was saved. */
export const SNAPSHOT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** A dish as the session page lists it (name, category, times for the timeline). */
export interface SnapshotDish {
  id: number;
  name: string;
  category: string | null;
  prep_time_min: number | null;
  cook_time_min: number | null;
  session_fit: string | null;
}

/** The session page's own fields, nothing more. */
export interface SnapshotSession {
  id: number;
  client_name: string | null;
  session_date: string | null;
  session_time: string | null;
  session_window_hours: number | null;
  serving_size: number | null;
  status: SessionStatus;
  chef_notes: string | null;
  dishes: SnapshotDish[];
}

/** A grocery list line as the Grocery tab shows it. */
export interface SnapshotGroceryItem {
  ingredient_name: string;
  total_quantity: string;
  store_section: string;
  source_dishes: string[];
  is_checked: 0 | 1;
}

export interface SessionSnapshot {
  /** `${accountId}:${sessionId}` */
  key: string;
  version: number;
  accountId: number;
  sessionId: number;
  /** When the session's details were saved (ms since the epoch). */
  savedAt: number;
  /** When its grocery list was saved; null until the Grocery tab was opened online. */
  grocerySavedAt: number | null;
  /** Deleted after this (ms since the epoch). */
  expiresAt: number;
  /**
   * Saved ahead from the Dashboard, not opened on this device. Opening the
   * session makes it an ordinary (opened) copy. Absent on older copies.
   */
  prefetched?: boolean;
  /**
   * When the chef last opened it here (session or grocery list), which is what
   * the opened quota keeps by. Absent on older copies, and on ones saved ahead.
   */
  openedAt?: number;
  /** When the Dashboard last saved it ahead (throttles `isPrefetchDue`). */
  prefetchedAt?: number;
  session: SnapshotSession;
  grocery: SnapshotGroceryItem[] | null;
}

/** Where snapshots live: IndexedDB in the browser, memory in tests. */
export interface SnapshotBackend {
  all(): Promise<SessionSnapshot[]>;
  put(snapshot: SessionSnapshot): Promise<void>;
  remove(keys: string[]): Promise<void>;
  clear(): Promise<void>;
}

export const snapshotKey = (accountId: number, sessionId: number) => `${accountId}:${sessionId}`;

/** Copies only the fields the session page shows. */
export function toSessionData(detail: SessionDetail): SnapshotSession {
  return {
    id: detail.id,
    client_name: detail.client_name,
    session_date: detail.session_date,
    session_time: detail.session_time,
    session_window_hours: detail.session_window_hours,
    serving_size: detail.serving_size,
    status: detail.status,
    chef_notes: detail.chef_notes,
    dishes: (detail.dishes || []).map(d => ({
      id: d.id,
      name: d.name,
      category: d.category,
      prep_time_min: d.prep_time_min,
      cook_time_min: d.cook_time_min,
      session_fit: d.session_fit,
    })),
  };
}

/**
 * Whether the grocery list on screen, loaded for session `loadedFor`, may be
 * saved as session `sessionId`'s. The session page stays mounted when it
 * moves to another session, so its list can belong to the one it left.
 */
export const isGroceryFor = (loadedFor: number | null, sessionId: number): boolean => loadedFor === sessionId;

/** Copies only what each grocery line shows. */
export function toGroceryItems(items: readonly GroceryItem[]): SnapshotGroceryItem[] {
  return items.map(i => ({
    ingredient_name: i.ingredient_name,
    total_quantity: i.total_quantity,
    store_section: i.store_section,
    source_dishes: Array.isArray(i.source_dishes) ? [...i.source_dishes] : [],
    is_checked: i.is_checked ? 1 : 0,
  }));
}

const viewedAt = (s: SessionSnapshot) => Math.max(s.savedAt, s.grocerySavedAt ?? 0);
/** When an opened copy was last opened (a refresh saved ahead doesn't count). */
const openedRank = (s: SessionSnapshot) => s.openedAt ?? viewedAt(s);

/**
 * Whether the Dashboard should save session `existing` ahead again: it has no
 * copy yet, or neither the chef nor the Dashboard saved it in the last
 * `PREFETCH_EVERY_MS`.
 */
export function isPrefetchDue(existing: SessionSnapshot | null | undefined, now: number): boolean {
  if (!existing) return true;
  const last = Math.max(viewedAt(existing), existing.prefetchedAt ?? 0);
  return now - last >= PREFETCH_EVERY_MS;
}

/**
 * Which stored snapshots to delete: expired ones, ones in an old format,
 * other accounts' (when `accountId` is given), all but the `MAX_SNAPSHOTS`
 * most recently opened, and all but the `MAX_PREFETCHED` most recently saved
 * ahead. The two quotas are separate: saving ahead never drops an opened copy.
 */
export function snapshotsToDrop(list: readonly SessionSnapshot[], now: number, accountId?: number): string[] {
  const drop = new Set<string>();
  const live: SessionSnapshot[] = [];
  for (const s of list) {
    if (s.version !== SNAPSHOT_VERSION || s.expiresAt <= now || (accountId !== undefined && s.accountId !== accountId)) {
      drop.add(s.key);
    } else {
      live.push(s);
    }
  }
  // Newest first, per account: each account keeps its own last few (there is
  // only ever one, since another account's are deleted when it signs in).
  const perAccount = new Map<number, SessionSnapshot[]>();
  for (const s of live) perAccount.set(s.accountId, [...(perAccount.get(s.accountId) ?? []), s]);
  for (const group of perAccount.values()) {
    const opened = group.filter(s => !s.prefetched).sort((a, b) => openedRank(b) - openedRank(a));
    const ahead = group.filter(s => s.prefetched).sort((a, b) => viewedAt(b) - viewedAt(a));
    for (const s of opened.slice(MAX_SNAPSHOTS)) drop.add(s.key);
    for (const s of ahead.slice(MAX_PREFETCHED)) drop.add(s.key);
  }
  return [...drop];
}

export interface SaveOptions {
  /** On the demo account: its next reset (`YYYY-MM-DD HH:MM:SS` UTC); copies expire then. */
  demoResetAt?: string | null;
  /**
   * `clearCount` when the caller started: if a clear (sign-out) came since,
   * nothing is saved (a fetch that finished after the sign-out).
   */
  clearCount?: number;
}

export class SnapshotStore {
  /** Calls run one at a time, in order, so a sign-out's clear always comes after a save in flight. */
  private queue: Promise<unknown> = Promise.resolve();
  private clears = 0;

  /** How many times `clearAll` has been called (see `SaveOptions.clearCount`). */
  get clearCount(): number {
    return this.clears;
  }

  constructor(private backend: SnapshotBackend, private now: () => number = Date.now) {}

  private serial<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const next = this.queue.then(() => safely(fn));
    this.queue = next;
    return next;
  }

  private expiry(now: number, opts: SaveOptions): number {
    const ttl = now + SNAPSHOT_TTL_MS;
    const reset = parseUtcTimestamp(opts.demoResetAt);
    return reset !== null && reset < ttl ? reset : ttl;
  }

  private async prune(accountId?: number): Promise<SessionSnapshot[]> {
    const all = await this.backend.all();
    const drop = snapshotsToDrop(all, this.now(), accountId);
    if (drop.length) await this.backend.remove(drop);
    const dropped = new Set(drop);
    return all.filter(s => !dropped.has(s.key));
  }

  /** Saves (or refreshes) a session's details, keeping its saved grocery list. */
  async saveSession(accountId: number, detail: SessionDetail, opts: SaveOptions = {}): Promise<void> {
    await this.serial(async () => {
      const now = this.now();
      const key = snapshotKey(accountId, detail.id);
      const existing = (await this.prune(accountId)).find(s => s.key === key);
      await this.backend.put({
        key,
        version: SNAPSHOT_VERSION,
        accountId,
        sessionId: detail.id,
        savedAt: now,
        grocerySavedAt: existing?.grocerySavedAt ?? null,
        expiresAt: this.expiry(now, opts),
        prefetched: false,
        openedAt: now,
        ...(existing?.prefetchedAt ? { prefetchedAt: existing.prefetchedAt } : {}),
        session: toSessionData(detail),
        grocery: existing?.grocery ?? null,
      });
      await this.prune(accountId);
    });
  }

  /** Saves a session's grocery list (its details must have been saved first). */
  async saveGrocery(accountId: number, sessionId: number, items: readonly GroceryItem[], opts: SaveOptions = {}): Promise<void> {
    await this.serial(async () => {
      const now = this.now();
      const existing = (await this.prune(accountId)).find(s => s.key === snapshotKey(accountId, sessionId));
      if (!existing) return;
      await this.backend.put({
        ...existing,
        grocerySavedAt: now,
        expiresAt: this.expiry(now, opts),
        prefetched: false,
        openedAt: now,
        grocery: toGroceryItems(items),
      });
      await this.prune(accountId);
    });
  }

  /**
   * Saves an upcoming session ahead (from the Dashboard), with its grocery
   * list when that loaded (`null` keeps any list saved before). A session the
   * chef already opened here stays an opened copy, refreshed, and keeps its
   * place in the opened quota.
   */
  async savePrefetched(
    accountId: number, detail: SessionDetail, items: readonly GroceryItem[] | null, opts: SaveOptions = {},
  ): Promise<void> {
    await this.serial(async () => {
      if (opts.clearCount !== undefined && opts.clearCount !== this.clears) return;
      const now = this.now();
      const key = snapshotKey(accountId, detail.id);
      const existing = (await this.prune(accountId)).find(s => s.key === key);
      const opened = !!existing && !existing.prefetched;
      await this.backend.put({
        key,
        version: SNAPSHOT_VERSION,
        accountId,
        sessionId: detail.id,
        savedAt: now,
        grocerySavedAt: items ? now : existing?.grocerySavedAt ?? null,
        expiresAt: this.expiry(now, opts),
        prefetched: !opened,
        ...(opened && existing ? { openedAt: openedRank(existing) } : {}),
        prefetchedAt: now,
        session: toSessionData(detail),
        grocery: items ? toGroceryItems(items) : existing?.grocery ?? null,
      });
      await this.prune(accountId);
    });
  }

  /** Which of `sessionIds` are due to be saved ahead again (see `isPrefetchDue`). */
  async dueForPrefetch(accountId: number, sessionIds: readonly number[]): Promise<number[]> {
    return (await this.serial(async () => {
      const live = await this.prune(accountId);
      const now = this.now();
      return sessionIds.filter(id => isPrefetchDue(live.find(s => s.key === snapshotKey(accountId, id)), now));
    })) ?? [];
  }

  /** One session's snapshot, unless it's gone or expired. */
  async get(accountId: number, sessionId: number): Promise<SessionSnapshot | null> {
    return (await this.serial(async () => {
      const live = await this.prune();
      return live.find(s => s.key === snapshotKey(accountId, sessionId)) ?? null;
    })) ?? null;
  }

  /**
   * The snapshots to offer offline, newest first: the account that saved the
   * most recent one (other accounts' are deleted when one signs in, so in
   * practice that's every snapshot).
   */
  async listForOffline(): Promise<SessionSnapshot[]> {
    return (await this.serial(async () => {
      const live = await this.prune();
      if (!live.length) return [];
      live.sort((a, b) => viewedAt(b) - viewedAt(a));
      const accountId = live[0].accountId;
      return live.filter(s => s.accountId === accountId);
    })) ?? [];
  }

  /** The snapshot for `sessionId` from the account `listForOffline` picks. */
  async getForOffline(sessionId: number): Promise<SessionSnapshot | null> {
    const list = await this.listForOffline();
    return list.find(s => s.sessionId === sessionId) ?? null;
  }

  /** A signed-in account: delete every other account's snapshots. */
  async forgetOtherAccounts(accountId: number): Promise<void> {
    await this.serial(() => this.prune(accountId));
  }

  /** Sign-out, signed out by the server, account deleted: delete everything. */
  async clearAll(): Promise<void> {
    this.clears += 1;
    await this.serial(() => this.backend.clear());
  }
}

async function safely<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

/** For tests (and browsers without IndexedDB, where it keeps nothing past the page). */
export function memoryBackend(): SnapshotBackend & { rows: Map<string, SessionSnapshot> } {
  const rows = new Map<string, SessionSnapshot>();
  return {
    rows,
    all: async () => [...rows.values()].map(s => structuredClone(s)),
    put: async s => { rows.set(s.key, structuredClone(s)); },
    remove: async keys => { for (const k of keys) rows.delete(k); },
    clear: async () => { rows.clear(); },
  };
}

const DB_NAME = 'menustead-offline';
const STORE = 'sessions';

/** The browser's IndexedDB: one database, one object store keyed by `key`. */
export function indexedDbBackend(idb: IDBFactory): SnapshotBackend {
  let opening: Promise<IDBDatabase> | null = null;
  const open = () => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        // A newer version of the app upgrading the database in another tab.
        db.onversionchange = () => { db.close(); opening = null; };
        resolve(db);
      };
      req.onerror = () => { opening = null; reject(req.error); };
      req.onblocked = () => { opening = null; reject(new Error('IndexedDB blocked')); };
    });
    return opening;
  };
  const run = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
    const db = await open();
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    all: async () => ((await run<SessionSnapshot[]>('readonly', s => s.getAll() as IDBRequest<SessionSnapshot[]>)) ?? []),
    put: async snapshot => { await run('readwrite', s => { s.put(snapshot); }); },
    remove: async keys => { await run('readwrite', s => { for (const k of keys) s.delete(k); }); },
    clear: async () => {
      // Don't create the database just to empty it (a signed-out visitor, a client's booking page).
      if (!opening && typeof idb.databases === 'function') {
        const existing = await idb.databases();
        if (!existing.some(d => d.name === DB_NAME)) return;
      }
      await run('readwrite', s => { s.clear(); });
    },
  };
}

/** The app's store: IndexedDB when the browser has it, else nothing is kept past the page. */
export const snapshots = new SnapshotStore(
  typeof indexedDB !== 'undefined' ? indexedDbBackend(indexedDB) : memoryBackend(),
);
