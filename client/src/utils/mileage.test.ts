// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { fmtMiles, fmtRate, mileageCents, mileageRateError, milesError, optionalNumber } from './mileage';

describe('mileage inputs', () => {
  it('treats blank as "not recorded" and sends it as null', () => {
    expect(milesError('')).toBeNull();
    expect(milesError('  ')).toBeNull();
    expect(optionalNumber('')).toBeNull();
    expect(optionalNumber(' 12.5 ')).toBe('12.5');
  });

  it('takes plain numbers within the server limits', () => {
    for (const ok of ['0', '12', '12.5', '.5', '10000']) expect(milesError(ok)).toBeNull();
    for (const ok of ['0', '0.655', '0.70', '10']) expect(mileageRateError(ok)).toBeNull();
  });

  it('refuses what the server would refuse, naming the field and range', () => {
    for (const bad of ['-1', '10000.5', '12 miles', '1e3', 'abc']) {
      expect(milesError(bad)).toBe('Miles driven must be a number from 0 to 10,000');
    }
    for (const bad of ['-0.1', '10.01', '70 cents']) {
      expect(mileageRateError(bad)).toBe('Mileage rate must be a number from 0 to 10');
    }
  });
});

describe('mileage display', () => {
  it('formats miles and rates', () => {
    expect(fmtMiles(42.5)).toBe('42.5 mi');
    expect(fmtMiles(1234)).toBe('1,234 mi');
    expect(fmtRate(0.655)).toBe('$0.655/mi');
    expect(fmtRate(0.7)).toBe('$0.70/mi');
  });

  it('rounds miles × rate once, to cents, half up, like the server', () => {
    expect(mileageCents(42.5, 0.655)).toBe(2784); // $27.8375
    expect(mileageCents(40, 0.655)).toBe(2620);
    expect(mileageCents(0.5, 0.01)).toBe(1); // half a cent rounds up
    expect(mileageCents(0.4, 0.01)).toBe(0);
    expect(mileageCents(0.1, 0.7)).toBe(7); // float 0.1 × 0.7 doesn't drift
    expect(mileageCents(0, 0.7)).toBe(0);
  });
});
