// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { dashboardPrefetchInput } from './Dashboard';
import type { Chef, SessionListItem } from '../types';

const chef = { id: 7 } as Chef;
const upcoming = [{ id: 5, session_date: '2026-12-31' }] as SessionListItem[];

// The Dashboard's effect saves ahead exactly when this gives an input
// (the fetches themselves are covered in offline/prefetch.test.ts and the
// offline e2e spec; the client's unit tests have no DOM to run effects in).
describe('the Dashboard saving upcoming sessions for offline', () => {
  it('waits until the Dashboard has loaded, for a signed-in chef and an upcoming list that loaded', () => {
    expect(dashboardPrefetchInput(true, chef, upcoming, null)).toBeNull();
    expect(dashboardPrefetchInput(false, null, upcoming, null)).toBeNull();
    // The upcoming list failed to load: nothing to go by.
    expect(dashboardPrefetchInput(false, chef, null, null)).toBeNull();
  });

  it('then saves this account’s upcoming sessions ahead, on its clock', () => {
    expect(dashboardPrefetchInput(false, chef, upcoming, 'America/Chicago'))
      .toEqual({ accountId: 7, upcoming, timeZone: 'America/Chicago', demoResetAt: undefined });
  });

  it('on the demo account, the copies expire at its next reset', () => {
    const demo = { id: 9, demo: { next_reset_at: '2026-12-31 08:00:00' } } as Chef;
    expect(dashboardPrefetchInput(false, demo, [], null)?.demoResetAt).toBe('2026-12-31 08:00:00');
  });
});
