// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { SHELL_URL, routeFor, shouldFallBackToShell } from './routing';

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
