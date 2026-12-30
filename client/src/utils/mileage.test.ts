// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  changedMileageRates, fmtMiles, fmtRate, MAX_MILEAGE_RATE, MAX_MILES, mileageRateError, mileageYearError, mileageYears, milesError, milesHave,
  optionalNumber,
} from './mileage';

describe('mileage inputs', () => {
  it('treats blank as "not recorded" and sends it as null', () => {
    expect(milesError('')).toBeNull();
    expect(milesError('  ')).toBeNull();
    expect(mileageRateError(2025, '')).toBeNull();
    expect(optionalNumber('')).toBeNull();
    expect(optionalNumber(' 12.5 ')).toBe('12.5');
  });

  it('takes plain numbers within the server limits', () => {
    for (const ok of ['0', '12', '12.5', '.5', String(MAX_MILES)]) expect(milesError(ok)).toBeNull();
    for (const ok of ['0', '0.655', '0.70', String(MAX_MILEAGE_RATE)]) expect(mileageRateError(2025, ok)).toBeNull();
  });

  it('refuses what the server would refuse, naming the field, year and range', () => {
    for (const bad of ['-1', '10000.5', '12 miles', '1e3', 'abc']) {
      expect(milesError(bad)).toBe('Miles driven must be a number from 0 to 10,000');
    }
    for (const bad of ['-0.1', '10.01', '70 cents', '6.55e-1']) {
      expect(mileageRateError(2025, bad)).toBe('The 2025 mileage rate must be a number from 0 to 10');
    }
  });

  it('adds only years the server takes', () => {
    for (const ok of ['2000', '2026', ' 2100 ']) expect(mileageYearError(ok)).toBeNull();
    for (const bad of ['', '1999', '2101', '26', '20x6', '02026']) {
      expect(mileageYearError(bad)).toBe('Enter a year from 2000 to 2100');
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

  it('says "1 mile has" but "N miles have"', () => {
    expect(milesHave(1)).toBe('1 mile has');
    expect(milesHave(1, 'in 2026')).toBe('1 mile in 2026 has');
    expect(milesHave(30, 'in 2026')).toBe('30 miles in 2026 have');
    expect(milesHave(0.5)).toBe('0.5 miles have');
    expect(milesHave(1234.5)).toBe('1,234.5 miles have');
  });

  it('lists this year, years with a rate and years with miles, newest first', () => {
    expect(mileageYears(2026, {}, [])).toEqual([2026]);
    expect(mileageYears(2026, { 2024: 0.67, 2026: 0.7 }, [2025, 2024])).toEqual([2026, 2025, 2024]);
    expect(mileageYears(2026, { 2027: 0.8 }, [2019])).toEqual([2027, 2026, 2019]);
  });
});

describe('changedMileageRates', () => {
  const loaded = { '2026': 0.7, '2025': 0.655 };

  it('sends nothing when no input changed, so a save leaves the rates alone', () => {
    expect(changedMileageRates(loaded, { '2026': '0.7', '2025': '0.655' })).toBeNull();
    expect(changedMileageRates({}, { '2026': '' })).toBeNull();
    expect(changedMileageRates({}, {})).toBeNull();
  });

  it('compares values, not spelling: "0.70" or " .7 " is the loaded 0.7', () => {
    expect(changedMileageRates(loaded, { '2026': '0.70', '2025': ' 0.655 ' })).toBeNull();
    expect(changedMileageRates(loaded, { '2026': ' .7 ', '2025': '+0.6550' })).toBeNull();
    expect(changedMileageRates({ '2024': 0 }, { '2024': '0.00' })).toBeNull();
  });

  it('sends only the years changed here: a set, a new rate and a clear', () => {
    expect(changedMileageRates(loaded, { '2026': '0.725', '2025': '0.655', '2024': '0.67' }))
      .toEqual({ '2026': '0.725', '2024': '0.67' });
    expect(changedMileageRates(loaded, { '2026': '0.7', '2025': '  ' })).toEqual({ '2025': '' });
    expect(changedMileageRates({ '2024': 0.5 }, { '2024': '0' })).toEqual({ '2024': '0' });
  });

  it("doesn't clear a year left blank as loaded, even if another tab has since set it", () => {
    // The page loaded with no 2026 rate; the P&L card then saved one. Saving
    // Settings with 2026 still blank must not send 2026 at all.
    const drafts = { '2026': '', '2025': '0.66' };
    expect(changedMileageRates({ '2025': 0.655 }, drafts)).toEqual({ '2025': '0.66' });
  });
});
