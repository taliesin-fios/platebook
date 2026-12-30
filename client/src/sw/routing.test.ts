// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { afterEach, describe, expect, it, vi } from 'vitest';
import { NAVIGATION_TIMEOUT_MS, SHELL_URL, networkFirst, precacheMode, routeFor, shouldFallBackToShell } from './routing';

const ORIGIN = 'https://menustead.example';
const precached = new Set([SHELL_URL, '/assets/index-abc.js', '/assets/index-abc.css', '/icons/icon-192.png']);
const route = (url: string, mode = 'cors', method = 'GET') => routeFor({ url, mode, method }, ORIGIN, precached);

describe('service worker routing', () => {
  it('loads pages from the network first (offline: the cached shell)', () => {
    expect(route(`${ORIGIN}/sessions/12`, 'navigate')).toBe('navigate');
    expect(route(`${ORIGIN}/`, 'navigate')).toBe('navigate');
  });

  it('serves this build’s files from the cache', () => {
    expect(route(`${ORIGIN}/assets/index-abc.js`, 'cors')).toBe('asset');
    expect(route(`${ORIGIN}/assets/index-abc.css`, 'no-cors')).toBe('asset');
    expect(route(`${ORIGIN}/icons/icon-192.png`, 'no-cors')).toBe('asset');
  });

  it('never touches the API, so no API response is ever cached', () => {
    expect(route(`${ORIGIN}/api/sessions/12`)).toBe('bypass');
    expect(route(`${ORIGIN}/api/sessions/12/grocery`)).toBe('bypass');
    expect(route(`${ORIGIN}/api/auth/me`, 'navigate')).toBe('bypass');
    expect(route(`${ORIGIN}/api`)).toBe('bypass');
    expect(route(`${ORIGIN}/health`)).toBe('bypass');
  });

  it('leaves writes, other sites and unknown files alone', () => {
    expect(route(`${ORIGIN}/sessions/12`, 'navigate', 'POST')).toBe('bypass');
    expect(route('https://fonts.googleapis.com/css2?family=DM+Sans')).toBe('bypass');
    expect(route(`${ORIGIN}/assets/old-chunk.js`)).toBe('bypass');
    expect(route(`${ORIGIN}/og-image.png`, 'no-cors')).toBe('bypass');
    // The shell itself is only for page loads, from the network first.
    expect(route(`${ORIGIN}${SHELL_URL}`)).toBe('bypass');
    expect(route('not a url')).toBe('bypass');
  });

  it('falls back to the shell when a proxy says the server is down', () => {
    expect([502, 503, 504].every(shouldFallBackToShell)).toBe(true);
    expect([200, 404, 500].some(shouldFallBackToShell)).toBe(false);
  });
});

describe('page loads: network first, the cached shell as a fallback', () => {
  afterEach(() => { vi.useRealTimers(); });

  const page = (body: string, status = 200) => new Response(body, { status });
  const shell = () => Promise.resolve(page('cached shell'));
  const noShell = () => Promise.resolve(undefined);
  /** A network answer that comes after `ms`. */
  const slow = (ms: number, res: () => Response) => () => new Promise<Response>(resolve => { setTimeout(() => resolve(res()), ms); });

  it('uses the network’s page when it answers in time', async () => {
    vi.useFakeTimers();
    const res = networkFirst(slow(1_000, () => page('live')), shell);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await (await res).text()).toBe('live');
  });

  it('shows the cached shell when the network takes too long (one bar of signal)', async () => {
    vi.useFakeTimers();
    let settled = false;
    const res = networkFirst(slow(60_000, () => page('live')), shell).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(NAVIGATION_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await res).text()).toBe('cached shell');
    expect(NAVIGATION_TIMEOUT_MS).toBeGreaterThanOrEqual(4_000);
    expect(NAVIGATION_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it('keeps waiting for a slow network when there is no cached shell', async () => {
    vi.useFakeTimers();
    const res = networkFirst(slow(20_000, () => page('live')), noShell);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await (await res).text()).toBe('live');
  });

  it('shows the cached shell with no connection, or when a proxy says the server is down', async () => {
    expect(await (await networkFirst(() => Promise.reject(new TypeError('Failed to fetch')), shell)).text()).toBe('cached shell');
    expect(await (await networkFirst(() => Promise.resolve(page('Bad gateway', 502)), shell)).text()).toBe('cached shell');
    // Any other answer is the server's own, a 404 or a 500 included.
    expect((await networkFirst(() => Promise.resolve(page('Not found', 404)), shell)).status).toBe(404);
    expect((await networkFirst(() => Promise.resolve(page('Bad gateway', 502)), noShell)).status).toBe(502);
    expect((await networkFirst(() => Promise.reject(new TypeError('offline')), noShell)).type).toBe('error');
  });

  it('a cache that fails counts as no shell, and is asked only once', async () => {
    let asked = 0;
    const brokenShell = () => { asked += 1; return Promise.reject(new Error('cache gone')); };
    expect((await networkFirst(() => Promise.reject(new TypeError('offline')), brokenShell)).type).toBe('error');
    expect(asked).toBe(1);
    asked = 0;
    expect((await networkFirst(() => Promise.resolve(page('Bad gateway', 502)), brokenShell)).status).toBe(502);
    expect(asked).toBe(1);

    // Too slow, no usable shell, then the network fails too: still one ask.
    vi.useFakeTimers();
    asked = 0;
    const late = () => new Promise<Response>((_, reject) => { setTimeout(() => reject(new TypeError('offline')), 10_000); });
    const res = networkFirst(late, brokenShell);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await res).type).toBe('error');
    expect(asked).toBe(1);
  });
});

describe('install: how each file is fetched for the cache', () => {
  it('lets hashed assets come from the HTTP cache, and skips it for files whose name stays the same', () => {
    expect(precacheMode('/assets/index-abc.js')).toBe('default');
    expect(precacheMode('/assets/index-abc.css')).toBe('default');
    for (const path of [SHELL_URL, '/manifest.webmanifest', '/icons/icon-192.png', '/icons/apple-touch-icon.png', '/favicon.svg']) {
      expect(precacheMode(path), path).toBe('reload');
    }
  });
});
