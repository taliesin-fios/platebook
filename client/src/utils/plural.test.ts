// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { dishes, plural } from './plural';

describe('plural', () => {
  it('uses the singular only for exactly one', () => {
    expect(plural(1, 'conflict', 'conflicts')).toBe('1 conflict');
    expect(plural(0, 'conflict', 'conflicts')).toBe('0 conflicts');
    expect(plural(2, 'conflict', 'conflicts')).toBe('2 conflicts');
  });
  it('counts dishes, treating a missing count as none', () => {
    expect(dishes(1)).toBe('1 dish');
    expect(dishes(4)).toBe('4 dishes');
    expect(dishes(null)).toBe('0 dishes');
    expect(dishes(undefined)).toBe('0 dishes');
  });
});
