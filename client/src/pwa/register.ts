// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Registers the service worker (production builds, signed-in chefs) and
 * tells the app when a newer version is installed and waiting, so it can
 * offer "A new version is ready — Reload" instead of switching code under an
 * open page.
 */
import { useSyncExternalStore } from 'react';

let registered = false;
let waiting: ServiceWorker | null = null;
const listeners = new Set<() => void>();
const setWaiting = (w: ServiceWorker | null) => {
  waiting = w;
  for (const l of listeners) l();
};

/** A new worker counts as an update only when an older one runs this page. */
function watch(reg: ServiceWorkerRegistration) {
  if (reg.waiting && navigator.serviceWorker.controller) setWaiting(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const next = reg.installing;
    next?.addEventListener('statechange', () => {
      if (next.state === 'installed' && navigator.serviceWorker.controller) setWaiting(next);
    });
  });
  // A tab left open for days still hears about deploys when it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reg.update().catch(() => {});
  });
}

export function registerServiceWorker(): void {
  if (registered || !import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  registered = true;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(watch).catch(() => {
    // No offline support in this browser (private mode, blocked): the app works as before.
  });
}

/** Switch to the waiting version and reload once it has taken over. */
export function applyUpdate(): void {
  const w = waiting;
  if (!w) {
    window.location.reload();
    return;
  }
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  });
  w.postMessage({ type: 'SKIP_WAITING' });
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};

/** True once a newer version is installed and waiting for a reload. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(subscribe, () => waiting !== null, () => false);
}
