// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { RETRY_DELAYS_MS, isNetworkError, isUnreachableStatus, recheckPlan, retryDelayMs } from './network';

describe('re-checking a server that can’t be reached', () => {
  it('backs off: 15 s, 30 s, then every 60 s', () => {
    expect([1, 2, 3, 4, 5, 50].map(retryDelayMs)).toEqual([15_000, 30_000, 60_000, 60_000, 60_000, 60_000]);
    expect(RETRY_DELAYS_MS[0]).toBe(15_000);
  });

  it('never re-checks straight away, even before the first failure is counted', () => {
    expect(retryDelayMs(0)).toBe(15_000);
    expect(retryDelayMs(-1)).toBe(15_000);
    for (let n = 0; n < 100; n++) expect(retryDelayMs(n)).toBeGreaterThanOrEqual(15_000);
  });

  it('asks about once a minute, not in a loop: 12 checks in ten minutes', () => {
    let elapsed = 0;
    let checks = 1;
    while (elapsed + retryDelayMs(checks) <= 10 * 60_000) {
      elapsed += retryDelayMs(checks);
      checks += 1;
    }
    // 0 s, 15 s, 45 s, 105 s, then once a minute to 585 s.
    expect(checks).toBe(12);
  });
});

describe('when to ask again while a saved copy is on screen', () => {
  it('at once when the browser comes back online', () => {
    expect(recheckPlan(true, true, false, 1)).toBe('now');
    expect(recheckPlan(true, true, false, 7)).toBe('now');
  });

  it('on the backoff while the browser thinks it is online (the server is the problem)', () => {
    expect(recheckPlan(true, true, true, 1)).toBe(15_000);
    expect(recheckPlan(true, true, true, 2)).toBe(30_000);
    expect(recheckPlan(true, true, true, 9)).toBe(60_000);
  });

  it('not while offline (it waits for the connection), nor with nothing to re-check', () => {
    expect(recheckPlan(true, false, true, 1)).toBeNull();
    expect(recheckPlan(true, false, false, 1)).toBeNull();
    expect(recheckPlan(false, true, false, 1)).toBeNull();
    expect(recheckPlan(false, true, true, 1)).toBeNull();
  });
});

describe('what counts as unreachable', () => {
  it('a failed fetch, or a proxy’s 502/503/504', () => {
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isNetworkError(new Error('Request failed: 500'))).toBe(false);
    expect([502, 503, 504].every(isUnreachableStatus)).toBe(true);
    expect([200, 401, 404, 500].some(isUnreachableStatus)).toBe(false);
  });
});
