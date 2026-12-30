// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * What the service worker does with each request (`sw.ts`). Kept apart, and
 * free of service-worker types, so it can be unit-tested.
 *
 * - `navigate`: a page load. Network first, so every deploy is picked up at
 *   once; with no connection, a proxy's "server down", or no answer within
 *   `NAVIGATION_TIMEOUT_MS` (a signal that's there but useless), the cached
 *   app shell (`SHELL_URL`).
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

/**
 * How long a page load waits for the network before showing the cached app
 * instead (a basement's one bar of signal). The cached app is this build's
 * own `index.html`, so it then loads the live data as usual if it can.
 */
export const NAVIGATION_TIMEOUT_MS = 4_500;

/**
 * A page load, network first: the network's answer, or the cached shell when
 * the network fails, answers 502/503/504, or takes longer than `timeoutMs`
 * (only when a shell is cached: with none, it keeps waiting for the network).
 * The cache is asked at most once, and a cache that fails counts as no shell.
 */
export async function networkFirst(
  network: () => Promise<Response>,
  shell: () => Promise<Response | undefined>,
  timeoutMs: number = NAVIGATION_TIMEOUT_MS,
): Promise<Response> {
  let cachedShell: Promise<Response | undefined> | undefined;
  const shellOnce = () => (cachedShell ??= shell().catch(() => undefined));
  const fromNetwork = network();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), timeoutMs); });
  try {
    const first = await Promise.race([fromNetwork, late]);
    if (first === 'late') {
      const cached = await shellOnce();
      if (cached) {
        fromNetwork.catch(() => {});
        return cached;
      }
      return await fromNetwork;
    }
    if (shouldFallBackToShell(first.status)) return (await shellOnce()) ?? first;
    return first;
  } catch {
    // Only the network can throw here (shellOnce never rejects).
    return (await shellOnce()) ?? Response.error();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How the install fetches each file to cache. Hashed `/assets/*` names change
 * with their content, so the browser's HTTP cache (where they're `immutable`)
 * is as good as the network. Everything else keeps its name across deploys,
 * so it skips the HTTP cache (`reload`) to get this build's copy.
 */
export const precacheMode = (path: string): RequestCache => (path.startsWith('/assets/') ? 'default' : 'reload');
