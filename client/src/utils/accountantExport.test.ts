// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  accountantExportFilename, accountantExportUrl, exportYears, monthRangeError,
} from './accountantExport';

const year = (y: number) => ({ year: y, fromMonth: 1, toMonth: 12 });

describe('accountant export', () => {
  it('asks for the whole year without month parameters', () => {
    expect(accountantExportUrl('income', year(2025))).toBe('/api/costs/accountant/income?year=2025');
  });

  it('sends only the months that differ from the whole year', () => {
    expect(accountantExportUrl('quickbooks', { year: 2025, fromMonth: 4, toMonth: 12 }))
      .toBe('/api/costs/accountant/quickbooks?year=2025&from_month=4');
    expect(accountantExportUrl('mileage', { year: 2025, fromMonth: 1, toMonth: 3 }))
      .toBe('/api/costs/accountant/mileage?year=2025&to_month=3');
  });

  it('names files like the server does', () => {
    expect(accountantExportFilename('income', year(2025))).toBe('income-2025.csv');
    expect(accountantExportFilename('mileage', { year: 2025, fromMonth: 3, toMonth: 3 }))
      .toBe('mileage-log-2025-03.csv');
    expect(accountantExportFilename('quickbooks', { year: 2025, fromMonth: 1, toMonth: 3 }))
      .toBe('quickbooks-bank-upload-2025-01-to-03.csv');
    expect(accountantExportFilename('expenses', { year: 2024, fromMonth: 10, toMonth: 12 }))
      .toBe('expenses-2024-10-to-12.csv');
  });

  it('refuses a range that ends before it starts', () => {
    expect(monthRangeError({ year: 2025, fromMonth: 5, toMonth: 4 })).toMatch(/must not be after/);
    expect(monthRangeError({ year: 2025, fromMonth: 4, toMonth: 4 })).toBeNull();
  });

  it('offers ten years, never before 2000', () => {
    expect(exportYears(2026)).toEqual([2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017]);
    expect(exportYears(2003)).toEqual([2003, 2002, 2001, 2000]);
  });
});
