// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { PnlTable } from './ProfitLoss';
import type { PnlMonth, PnlReport } from '../types';

const month = (n: number, over: Partial<PnlMonth> = {}): PnlMonth => ({
  month: n, revenue: 0, sales_tax: 0, ingredient_costs: 0, net: 0, invoices_paid: 0, sessions: 0,
  miles: 0, mileage: 0, miles_without_rate: 0, net_after_mileage: 0, ...over,
});

const report = (march: Partial<PnlMonth>, mileage_rate: number | null = null): PnlReport => {
  const months = Array.from({ length: 12 }, (_, i) => month(i + 1, i === 2 ? march : {}));
  return { year: 2026, months, totals: month(0, march), deposits_received: 0, mileage_rate };
};

const render = (r: PnlReport) => renderToStaticMarkup(<MemoryRouter><PnlTable report={r} /></MemoryRouter>);

describe('PnlTable', () => {
  it('has no Mileage column or mileage notes in a year without miles', () => {
    const html = render(report({ revenue: 300, ingredient_costs: 40, net: 260, net_after_mileage: 260 }));
    expect(html).not.toContain('Mileage</th>');
    expect(html).not.toContain('Net before mileage');
    expect(html).not.toContain('no mileage rate');
    expect(html).toContain('$260.00');
  });

  it('shows mileage and nets after it once the year has miles', () => {
    const html = render(report({
      revenue: 300, ingredient_costs: 40, net: 260, miles: 42.5, mileage: 27.84, net_after_mileage: 232.16,
    }, 0.655));
    expect(html).toContain('Mileage</th>');
    expect(html).toContain('$27.84');
    expect(html).toContain('$232.16');
    expect(html).toContain('Net before mileage: $260.00');
    expect(html).toContain('Miles driven: 42.5 mi, mileage $27.84 (your rate now: $0.655/mi)');
    expect(html).not.toContain('no mileage rate');
  });

  it('asks for a rate when some miles have none', () => {
    const html = render(report({ miles: 30, miles_without_rate: 30 }));
    expect(html).toContain('30 mi have no mileage rate, so they count as $0.');
    expect(html).toContain('href="/settings#mileage"');
    expect(html).not.toContain('your rate now');
  });
});
