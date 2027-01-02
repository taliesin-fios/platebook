// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { PnlTable } from './ProfitLoss';
import type { PnlMonth, PnlReport } from '../types';

const month = (n: number, over: Partial<PnlMonth> = {}): PnlMonth => ({
  month: n, revenue: 0, sales_tax: 0, ingredient_costs: 0, net: 0, invoices_paid: 0, sessions: 0,
  miles: 0, mileage: 0, miles_without_rate: 0, net_after_mileage: 0, other_expenses: 0, ...over,
});

const report = (march: Partial<PnlMonth>, year_mileage_rate: number | null = null): PnlReport => {
  const months = Array.from({ length: 12 }, (_, i) => month(i + 1, i === 2 ? march : {}));
  return { year: 2026, months, totals: month(0, march), deposits_received: 0, year_mileage_rate };
};

const render = (r: PnlReport) => renderToStaticMarkup(<MemoryRouter><PnlTable report={r} /></MemoryRouter>);

describe('PnlTable', () => {
  it('has no Mileage column or mileage notes in a year without miles', () => {
    const html = render(report({ revenue: 300, ingredient_costs: 40, net: 260, net_after_mileage: 260 }));
    expect(html).not.toContain('Mileage</th>');
    expect(html).toContain('>Net</th>');
    expect(html).not.toContain('Net before mileage');
    expect(html).not.toContain('no mileage rate');
    expect(html).toContain('$260.00');
  });

  it("shows mileage at the year's rate and nets after it once the year has miles", () => {
    const html = render(report({
      revenue: 300, ingredient_costs: 40, net: 260, miles: 42.5, mileage: 27.84, net_after_mileage: 232.16,
    }, 0.655));
    expect(html).toContain('Mileage</th>');
    expect(html).toContain('>Net after mileage</th>');
    expect(html).toContain('$27.84');
    expect(html).toContain('$232.16');
    expect(html).toContain('Net before mileage: $260.00');
    expect(html).toContain('Miles driven: 42.5 mi, mileage $27.84 at your 2026 rate of $0.655/mi');
    expect(html).not.toContain('no mileage rate');
    expect(html).not.toContain('pnl-mileage-rate-2026');
  });

  it("offers to set the year's rate when its miles have none", () => {
    const html = render(report({ miles: 30, miles_without_rate: 30 }));
    expect(html).toContain('30 miles in 2026 have no mileage rate, so they count as $0.');
    expect(html).toContain('Set your 2026 mileage rate here');
    expect(html).toContain('href="/settings#mileage"');
    expect(html).toContain('<label for="pnl-mileage-rate-2026"');
    expect(html).toContain('Your 2026 rate ($ per mile)');
    expect(html).toContain('Save 2026 rate');
    expect(html).not.toContain('at your 2026 rate');
  });

  it('says "1 mile has" for a single mile', () => {
    const html = render(report({ miles: 1, miles_without_rate: 1 }));
    expect(html).toContain('1 mile in 2026 has no mileage rate, so it counts as $0.');
  });

  it('treats a $0 rate as a rate', () => {
    const html = render(report({ miles: 30, mileage: 0 }, 0));
    expect(html).toContain('at your 2026 rate of $0.00/mi');
    expect(html).not.toContain('no mileage rate');
  });

  it('has no Other column in a year without other business expenses', () => {
    const html = render(report({ revenue: 300, ingredient_costs: 40, net: 260, net_after_mileage: 260 }));
    expect(html).not.toContain('>Other</th>');
    expect(html).not.toContain('Other business expenses:');
  });

  it('shows other business expenses in their own column, taken off the net', () => {
    const html = render(report({
      revenue: 300, ingredient_costs: 40, other_expenses: 129.5, net: 130.5, net_after_mileage: 130.5,
    }));
    expect(html).toContain('>Other</th>');
    expect(html).toContain('$129.50');
    expect(html).toContain('>Net</th>');
    expect(html).toContain('$130.50');
    expect(html).toContain('Other business expenses: $129.50');
  });
});
