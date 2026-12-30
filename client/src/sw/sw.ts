// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The service worker (built to `/sw.js` by `pwa/vitePlugin.ts`, which fills
 * in the file list and version below). Type-checked on its own with
 * `tsconfig.sw.json` (WebWorker types).
 *
 * Install: caches this build's files. It does not take over by itself: an
 * open page shows "A new version is ready — Reload", and Reload asks it to
 * (`SKIP_WAITING`), so a page never runs half old and half new code. Pages
 * load from the network first anyway, so a deploy reaches every online
 * visit straight away; the cache is for when there's no connection.
 */
import { CACHE_PREFIX, SHELL_URL, networkFirst, precacheMode, routeFor } from './routing';

declare const self: ServiceWorkerGlobalScope;
/** Replaced at build time: every file of this build, as root-relative URLs. */
declare const __MENUSTEAD_PRECACHE__: string[];
/** Replaced at build time: a hash of this build's files. */
declare const __MENUSTEAD_SW_VERSION__: string;

const PRECACHE: string[] = __MENUSTEAD_PRECACHE__;
const CACHE = `${CACHE_PREFIX}${__MENUSTEAD_SW_VERSION__}`;
const precached = new Set(PRECACHE);

self.addEventListener('install', event => {
  // index.html, the manifest and icons skip the HTTP cache ('reload'), so the
  // shell is this build's; hashed assets may come from it.
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(PRECACHE.map(url => new Request(url, { cache: precacheMode(url) })))),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(CACHE_PREFIX) && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  const data: unknown = event.data;
  if (data && typeof data === 'object' && (data as { type?: unknown }).type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

function fromCache(request: Request | string): Promise<Response | undefined> {
  // caches.match, not caches.open: opening a cache that sign-out (or the
  // next version's activate) deleted would create it again, empty.
  // ignoreVary: the server's responses vary on Origin (its CORS layer), and a
  // module script's request carries one while the install's didn't. A
  // precached file is the same whoever asks, so the header doesn't matter.
  return caches.match(request, { cacheName: CACHE, ignoreVary: true });
}

function navigate(request: Request): Promise<Response> {
  return networkFirst(() => fetch(request), () => fromCache(SHELL_URL));
}

async function asset(request: Request): Promise<Response> {
  return (await fromCache(request)) ?? fetch(request);
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const route = routeFor({ method: request.method, url: request.url, mode: request.mode }, self.location.origin, precached);
  if (route === 'navigate') event.respondWith(navigate(request));
  else if (route === 'asset') event.respondWith(asset(request));
  // 'bypass': no respondWith, so the browser handles it as if there were no worker.
});
