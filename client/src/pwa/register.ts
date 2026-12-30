// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Registers the service worker (production builds, signed-in chefs; signing
 * out unregisters it) and tells the app when a newer version is ready, so it
 * can offer "A new version is ready — Reload" instead of switching code under
 * an open page.
 *
 * The logic is in `createUpdater`, which takes the browser's service worker
 * container (or a fake one, in the tests), so it can be unit-tested.
 */
import { useSyncExternalStore } from 'react';

/**
 * The service worker's cache names start with this (`CACHE_PREFIX` in
 * `sw/routing.ts`; a test keeps them equal). Not imported from there: a module
 * shared with the app would make `/sw.js` import a chunk.
 */
export const SW_CACHE_PREFIX = 'menustead-shell-';

/** The parts of a `ServiceWorker` used here. */
export interface WorkerLike {
  readonly state: string;
  postMessage(message: unknown): void;
  addEventListener(type: 'statechange', listener: () => void): void;
}

/** The parts of a `ServiceWorkerRegistration` used here. */
export interface RegistrationLike {
  readonly waiting: WorkerLike | null;
  readonly installing: WorkerLike | null;
  addEventListener(type: 'updatefound', listener: () => void): void;
  update(): Promise<unknown>;
}

/** The parts of `navigator.serviceWorker` used here. */
export interface ContainerLike {
  readonly controller: WorkerLike | null;
  addEventListener(type: 'controllerchange', listener: () => void): void;
}

export interface UpdaterEnv {
  container: ContainerLike;
  reload: () => void;
  /** Calls `listener` whenever the tab comes back into view. */
  onVisible: (listener: () => void) => void;
}

export interface Updater {
  /** Follow a registration: its waiting worker, and new ones as they install. */
  watch(reg: RegistrationLike): void;
  /** The banner's Reload: switch to the new version, and reload once it runs this page. */
  applyUpdate(): void;
  /** Whether a newer version is ready (waiting, or already switched to by another tab). */
  isReady(): boolean;
}

const finished = (w: WorkerLike) => w.state === 'activated' || w.state === 'redundant';

export function createUpdater(env: UpdaterEnv, notify: () => void = () => {}): Updater {
  const { container } = env;
  // Whether an older worker ran this page: then a new one taking over is an
  // update (on a first visit, the first worker taking over is not).
  let controlled = !!container.controller;
  // The new version, while it waits for a Reload.
  let waiting: WorkerLike | null = null;
  // Another tab's Reload already switched every tab to it: this one only needs a reload.
  let takenOver = false;
  let asked = false;
  let reloaded = false;

  const reloadOnce = () => {
    if (reloaded) return;
    reloaded = true;
    env.reload();
  };
  const setWaiting = (w: WorkerLike) => {
    if (takenOver || w === waiting) return;
    waiting = w;
    notify();
  };

  // One lasting listener. A new worker took over this page: after this tab's
  // Reload, reload (once). Otherwise another tab switched (`skipWaiting`
  // switches every tab): keep the banner, as this page still runs the old
  // code, but Reload now only reloads. It never reloads a tab by itself.
  container.addEventListener('controllerchange', () => {
    if (asked) {
      reloadOnce();
      return;
    }
    if (!controlled) {
      controlled = true;
      return;
    }
    if (!takenOver) {
      takenOver = true;
      waiting = null;
      notify();
    }
  });

  return {
    watch(reg) {
      if (reg.waiting && container.controller) setWaiting(reg.waiting);
      let followed: WorkerLike | null = null;
      const follow = (next: WorkerLike | null) => {
        if (!next || next === followed) return;
        followed = next;
        next.addEventListener('statechange', () => {
          if (next.state === 'installed' && container.controller) setWaiting(next);
        });
      };
      // A worker already installing when register() resolved: its
      // `updatefound` may have fired already, so follow it here too (once).
      follow(reg.installing);
      reg.addEventListener('updatefound', () => follow(reg.installing));
      // A tab left open for days still hears about deploys when it comes back.
      env.onVisible(() => { reg.update().catch(() => {}); });
    },

    applyUpdate() {
      if (asked || reloaded) return;
      const w = waiting;
      // Nothing to switch to, or another tab already did: the new version
      // already runs this page's requests, so a reload is all it takes.
      if (!w || takenOver || finished(w) || container.controller === w) {
        reloadOnce();
        return;
      }
      asked = true;
      // `controllerchange` usually follows. If the worker finishes another
      // way first (activated by another tab, or replaced), reload anyway.
      w.addEventListener('statechange', () => {
        if (finished(w)) reloadOnce();
      });
      w.postMessage({ type: 'SKIP_WAITING' });
    },

    isReady: () => waiting !== null || takenOver,
  };
}

// ── The app's one updater, on the real navigator.serviceWorker ────────────────

const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };
let updater: Updater | null = null;
let registered = false;

const supported = () => typeof navigator !== 'undefined' && 'serviceWorker' in navigator;

export function registerServiceWorker(): void {
  if (registered || !import.meta.env.PROD || !supported()) return;
  registered = true;
  updater ??= createUpdater({
    container: navigator.serviceWorker,
    reload: () => window.location.reload(),
    onVisible: listener => document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') listener();
    }),
  }, notify);
  const u = updater;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(reg => u.watch(reg)).catch(() => {
    // No offline support in this browser (private mode, blocked): the app works as before.
  });
}

/**
 * On sign-out (and when the server has signed the chef out): remove the
 * service worker and its cached copy of the app, so a signed-out browser
 * keeps neither. The next sign-in registers it again. Never throws.
 */
export async function unregisterServiceWorker(): Promise<void> {
  if (!supported()) return;
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map(r => r.unregister()));
    if (typeof caches !== 'undefined') {
      for (const key of await caches.keys()) {
        if (key.startsWith(SW_CACHE_PREFIX)) await caches.delete(key);
      }
    }
  } catch {
    // Nothing to remove, or the browser refused: signing out goes on.
  }
  registered = false;
}

/** Switch to the new version and reload once it has taken over. */
export function applyUpdate(): void {
  if (updater) updater.applyUpdate();
  else window.location.reload();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};

/** True once a newer version is ready for a reload. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(subscribe, () => updater?.isReady() ?? false, () => false);
}
