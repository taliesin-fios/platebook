// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { fmtCents, fmtCentsGrouped, invoiceTotals, toCents } from './money';

describe('toCents', () => {
  it.each([
    [12.34, 1234],
    ['12.34', 1234],
    [0.495, 50], // half a cent rounds up, as on the server (toFixed gave 0.49)
    [1.005, 101], // 1.005 is 1.00499… as a float; the server rounds it to 6 places first
    [0.004, 0],
    [-0.005, 0], // half-up: -0.5 cent rounds toward +∞
    [-0.015, -1],
    [-0.016, -2],
    ['', 0],
    ['abc', 0],
    [null, 0],
    [undefined, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
    ['7.5 hours', 750], // parseFloat semantics, like the server's js::parse_float
    ['1e1', 100], // the server stops at an exponent: 1, not 10
    [1e303, 0], // beyond what the server can store: it keeps 0 (and nothing throws)
    ['9'.repeat(305), 0],
    [-1e303, 0],
  ])('%s → %s cents', (input, cents) => {
    expect(toCents(input)).toBe(cents);
  });
});

describe('invoiceTotals', () => {
  // Each case is also in server-rs/src/routes/invoices.rs (tests::totals_match_the_client),
  // so the two sides can't drift apart silently.
  it.each([
    { lines: [0.5, 0.5], rate: 9.5, sub: 100, tax: 10, total: 110 }, // float preview showed $1.09
    { lines: [2], rate: 7.25, sub: 200, tax: 15, total: 215 }, // 14.5¢ tax rounds up
    { lines: [4], rate: 8.875, sub: 400, tax: 36, total: 436 },
    { lines: [1.5 * 0.33, 1.5 * 0.33], rate: 0, sub: 100, tax: 0, total: 100 }, // each 0.495 line is 50¢
    { lines: [100, 25.5, '19.99'], rate: '8.25', sub: 14549, tax: 1200, total: 15749 },
    { lines: [], rate: 10, sub: 0, tax: 0, total: 0 },
    { lines: [50], rate: '', sub: 5000, tax: 0, total: 5000 },
    { lines: [3 * 19.99], rate: 0, sub: 5997, tax: 0, total: 5997 },
    { lines: [-10, 30], rate: 5, sub: 2000, tax: 100, total: 2100 }, // a discount line
    { lines: [100], rate: '1e1', sub: 10000, tax: 100, total: 10100 }, // typed "1e1": the server saves 1%
  ])('$lines at $rate% → $sub + $tax = $total', ({ lines, rate, sub, tax, total }) => {
    const t = invoiceTotals(lines, rate);
    expect(t.subtotalCents).toBe(sub);
    expect(t.taxCents).toBe(tax);
    expect(t.totalCents).toBe(total);
    expect(t.lineCents).toHaveLength(lines.length);
  });

  it('always adds up on screen: subtotal + tax = total', () => {
    for (let cents = 0; cents <= 2000; cents += 7) {
      for (const rate of [0, 6.5, 7.25, 8.875, 9.5, 13]) {
        const t = invoiceTotals([cents / 100], rate);
        expect(t.subtotalCents + t.taxCents).toBe(t.totalCents);
        expect(t.subtotalCents).toBe(cents);
      }
    }
  });

  it('handles large invoices exactly', () => {
    const t = invoiceTotals([9_999_999.99, 0.01], 9.25);
    expect(t.subtotalCents).toBe(1_000_000_000);
    expect(t.taxCents).toBe(92_500_000);
  });
});

describe('fmtCents', () => {
  it.each([
    [0, '$0.00'],
    [5, '$0.05'],
    [1234, '$12.34'],
    [100000, '$1000.00'],
    [-250, '-$2.50'],
  ])('%s → %s', (cents, text) => {
    expect(fmtCents(cents)).toBe(text);
  });
});

describe('fmtCentsGrouped', () => {
  it.each([
    [0, '$0.00'],
    [5, '$0.05'],
    [99999, '$999.99'],
    [100000, '$1,000.00'],
    [124050, '$1,240.50'],
    [100000000, '$1,000,000.00'],
    [-124050, '-$1,240.50'],
  ])('%s → %s', (cents, text) => {
    expect(fmtCentsGrouped(cents)).toBe(text);
  });
});
