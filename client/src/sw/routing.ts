// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * What the service worker does with each request (`sw.ts`). Kept apart, and
 * free of service-worker types, so it can be unit-tested.
 *
 * - `navigate`: a page load. Network first, so every deploy is picked up at
 *   once; with no connection, the cached app shell (`SHELL_URL`).
 * - `asset`: a file of this build (hashed JS and CSS, icons). From the cache,
 *   else the network.
 * - `bypass`: everything else, untouched. That includes every `/api/*` call:
 *   the service worker never caches API responses (the session pages keep
 *   their own small offline copies, see `offline/snapshotStore.ts`).
 */
export type SwRoute = 'navigate' | 'asset' | 'bypass';

/** The app shell served for any page when offline. */
export const SHELL_URL = '/index.html';

/** The cache this build's files go in; older builds' caches are deleted on activate. */
export const CACHE_PREFIX = 'menustead-shell-';

export interface SwRequest {
  method: string;
  url: string;
  mode: string;
}

export function routeFor(req: SwRequest, origin: string, precached: ReadonlySet<string>): SwRoute {
  if (req.method !== 'GET') return 'bypass';
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return 'bypass';
  }
  if (url.origin !== origin) return 'bypass';
  const path = url.pathname;
  if (path === '/api' || path.startsWith('/api/') || path === '/health') return 'bypass';
  if (req.mode === 'navigate') return 'navigate';
  if (precached.has(path) && path !== SHELL_URL) return 'asset';
  return 'bypass';
}

/** Statuses a proxy sends when the server behind it is down: the offline shell is more use. */
export const shouldFallBackToShell = (status: number): boolean => status === 502 || status === 503 || status === 504;
