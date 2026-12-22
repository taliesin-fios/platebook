// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  type CakePricingInput,
  type CakePricingOutcome,
  type CakePricingResult,
  cakeServings,
  describeCake,
  FALLBACK_DEFAULTS,
  invoiceLines,
  isUnreadable,
  lineCents,
  marginAndMarkup,
  marginToMarkup,
  packageCents,
  priceCake as outcomeOf,
  readNumber,
  resolveDefaults,
  tierServings,
} from './cakePricing';
import { invoiceTotals } from './money';
import fixtures from './cakePricing.fixtures.json';

/** The price, for inputs that have one. */
const priceCake = (input: CakePricingInput): CakePricingResult => {
  const r = outcomeOf(input);
  if (!r.ok) throw new Error(`no price: ${r.errors.join(', ')}`);
  return r;
};
const errorsOf = (r: CakePricingOutcome) => (r.ok ? [] : r.errors);

const base = (over: Partial<CakePricingInput> = {}): CakePricingInput => ({
  servings: 20,
  batchYield: 1,
  quantity: 1,
  ingredients: [{ name: 'Cake + buttercream', amount: '13.11' }],
  supplies: [{ name: 'Board + box', amount: '3.15' }],
  decorations: [],
  batchLabor: [{ name: 'Baking', hours: 2 }],
  orderLabor: [{ name: 'Decorating', hours: '3' }],
  hourlyRate: 25,
  overheadMode: 'per_cake',
  overheadPerCake: 20,
  overheadMonthly: 0,
  cakesPerMonth: 0,
  marginPct: 0,
  discount: '',
  deliveryFee: 0,
  roundTo: 0,
  ...over,
});

describe('shared examples (cakePricing.fixtures.json)', () => {
  for (const c of fixtures.cases) {
    it(c.name, () => {
      const r = outcomeOf({ ...fixtures.base, ...c.input } as CakePricingInput);
      if (c.expect) expect(r).toMatchObject({ ok: true, ...c.expect });
      else expect(r).toEqual({ ok: false, errors: c.errors });
    });
  }

  it('reads $120 on a $96 cost as a 20% margin and a 25% markup', () => {
    expect(marginAndMarkup(12000, 9600)).toEqual({ marginPct: 20, markupPct: 25 });
  });
});

describe('servings', () => {
  it('reads the Wilton chart for each shape and slice style', () => {
    expect(tierServings({ shape: 'round', size: 8 }, 'party')).toBe(20);
    expect(tierServings({ shape: 'round', size: 8 }, 'wedding')).toBe(24);
    expect(tierServings({ shape: 'square', size: 16 }, 'wedding')).toBe(128);
  });

  it('adds the tiers up', () => {
    const tiers = [
      { shape: 'round', size: 6 },
      { shape: 'round', size: 8 },
      { shape: 'round', size: 10 },
    ] as const;
    expect(cakeServings([...tiers], 'wedding')).toBe(12 + 24 + 38);
    expect(cakeServings([], 'party')).toBe(0);
  });
});

describe('priceCake', () => {
  it('totals materials, labor and overhead into the cost (a worked guide example)', () => {
    const r = priceCake(base());
    expect(r.materialsCents).toBe(1626);
    expect(r.laborHours).toBe(5);
    expect(r.laborCents).toBe(12500);
    expect(r.overheadCents).toBe(2000);
    expect(r.costCents).toBe(16126);
    // No margin, no rounding: the price is the cost.
    expect(r.cakePriceCents).toBe(16126);
    expect(r.profitCents).toBe(0);
    expect(r.warnings).toEqual([]);
  });

  it('prices on margin, not markup: 30% of the price is profit', () => {
    const r = priceCake(base({ marginPct: 30 }));
    // 161.26 / 0.7 = 230.371… → $230.38
    expect(r.cakePriceCents).toBe(23038);
    expect(r.profitCents).toBe(23038 - 16126);
    expect(r.marginPct).toBe(30);
    expect(r.markupPct).toBe(42.9);
  });

  it('rounds the price up to the chosen step, never down', () => {
    expect(priceCake(base({ marginPct: 30, roundTo: 1 })).cakePriceCents).toBe(23100);
    expect(priceCake(base({ marginPct: 30, roundTo: 5 })).cakePriceCents).toBe(23500);
    expect(priceCake(base({ marginPct: 30, roundTo: 10 })).cakePriceCents).toBe(24000);
    // Already on the step: unchanged.
    expect(priceCake(base({ ingredients: [], supplies: [], batchLabor: [], orderLabor: [], overheadPerCake: 100, roundTo: 5 })).cakePriceCents).toBe(10000);
  });

  it('adds delivery after the margin', () => {
    const r = priceCake(base({ marginPct: 30, roundTo: 5, deliveryFee: '20' }));
    expect(r.cakePriceCents).toBe(23500);
    expect(r.deliveryCents).toBe(2000);
    expect(r.totalCents).toBe(25500);
  });

  it('gives per-serving price, cost floor and real hourly pay', () => {
    const r = priceCake(base({ marginPct: 30, roundTo: 5 }));
    expect(r.perServingCents).toBe(1175); // 235 / 20
    expect(r.costPerServingCents).toBe(807); // 161.26 / 20, rounded up
    // (125 labor + 73.74 profit) / 5 h
    expect(r.effectiveHourlyCents).toBe(3975);
  });

  it('spreads monthly overhead over the cakes made', () => {
    const r = priceCake(base({ overheadMode: 'monthly', overheadMonthly: '400', cakesPerMonth: '12' }));
    expect(r.overheadCents).toBe(3333);
    // Fewer than one a month is fine; none is not, unless there is nothing to spread.
    expect(priceCake(base({ overheadMode: 'monthly', overheadMonthly: '400', cakesPerMonth: '0.5' })).overheadCents).toBe(80_000);
    expect(errorsOf(outcomeOf(base({ overheadMode: 'monthly', overheadMonthly: '400', cakesPerMonth: '' })))).toEqual(['cakes_per_month']);
    expect(priceCake(base({ overheadMode: 'monthly', overheadMonthly: '', cakesPerMonth: '' })).warnings).toContain('no_overhead');
  });

  it('warns when the baker is not being paid', () => {
    expect(priceCake(base({ hourlyRate: 0 })).warnings).toContain('no_labor');
    expect(priceCake(base({ batchLabor: [], orderLabor: [] })).warnings).toContain('no_labor');
  });

  it('allows margins up to 90% and refuses more', () => {
    expect(priceCake(base({ marginPct: 90 })).cakePriceCents).toBe(161260);
    expect(errorsOf(outcomeOf(base({ marginPct: '90.5' })))).toEqual(['margin']);
  });

  it('treats blank costs as zero', () => {
    const r = priceCake(base({
      ingredients: [{ name: '', amount: '' }],
      supplies: [],
      batchLabor: [{ name: '', hours: '' }],
      orderLabor: [],
      overheadPerCake: '',
      servings: 0,
    }));
    expect(r.costCents).toBe(0);
    expect(r.cakePriceCents).toBe(0);
    expect(r.perServingCents).toBeNull();
    expect(r.effectiveHourlyCents).toBeNull();
    expect(r.markupPct).toBeNull();
    expect(r.marginPct).toBe(0);
  });

  it('reports every problem at once', () => {
    expect(errorsOf(outcomeOf(base({ batchYield: 0, quantity: 'x', marginPct: '', deliveryFee: -1 }))))
      .toEqual(['bad_number', 'batch_yield', 'quantity', 'margin']);
  });

  it('warns when a discount takes the price below cost', () => {
    const r = priceCake(base({ marginPct: 0, discount: 10 }));
    expect(r.profitCents).toBe(-1000);
    expect(r.warnings).toContain('below_cost');
  });

  it('keeps fractional hours exact', () => {
    const r = priceCake(base({ batchLabor: [{ name: 'a', hours: 0.1 }], orderLabor: [{ name: 'b', hours: 0.2 }], hourlyRate: 30 }));
    expect(r.laborHours).toBe(0.3);
    expect(r.laborCents).toBe(900);
  });

  it('rounds labor half a cent up, in integers', () => {
    // 0.29 h × $14.50 = 420.5¢; float math gives 420.49999….
    const r = priceCake(base({ batchLabor: [{ name: 'a', hours: '0.29' }], orderLabor: [], hourlyRate: '14.50' }));
    expect(r.laborCents).toBe(421);
  });
});

describe('helpers', () => {
  it('converts margin to markup', () => {
    expect(marginToMarkup(40)).toBe(66.7);
    expect(marginToMarkup(0)).toBe(0);
    expect(marginToMarkup(100)).toBeNull();
  });

  it('describes the cake for an invoice line', () => {
    expect(describeCake([{ shape: 'round', size: 8 }], 20)).toBe('Custom cake: 8 in round, serves 20');
    expect(describeCake([
      { shape: 'round', size: 6 }, { shape: 'round', size: 8 }, { shape: 'round', size: 10 },
    ], 60)).toBe('Custom cake: 3 tiers (6, 8 and 10 in round), serves 60');
    expect(describeCake([
      { shape: 'round', size: 10 }, { shape: 'square', size: 6 },
    ], 0)).toBe('Custom cake: 2 tiers (6 in square and 10 in round)');
    expect(describeCake([], 12)).toBe('Custom cake, serves 12');
    expect(describeCake([{ shape: 'round', size: 8 }], 20, 3)).toBe('Custom cake: 8 in round, serves 20 each');
  });

  it('builds invoice lines with delivery only when there is some', () => {
    const r = priceCake(base({ marginPct: 30, roundTo: 5, deliveryFee: 20 }));
    expect(invoiceLines('Cake', r)).toEqual([
      { description: 'Cake', quantity: 1, unit_price: 235, sort_order: 0 },
      { description: 'Delivery', quantity: 1, unit_price: 20, sort_order: 1 },
    ]);
    expect(invoiceLines('Cake', priceCake(base()))).toHaveLength(1);
    const many = priceCake(base({ marginPct: 30, roundTo: 5, quantity: 2, discount: '12.50' }));
    expect(invoiceLines('Cake', many)).toEqual([
      { description: 'Cake', quantity: 2, unit_price: many.cakePriceCents / 100, sort_order: 0 },
      { description: 'Discount', quantity: 1, unit_price: -12.5, sort_order: 1 },
    ]);
  });

  it('resolves saved defaults, ignoring anything malformed', () => {
    expect(resolveDefaults(null)).toEqual(FALLBACK_DEFAULTS);
    expect(resolveDefaults([1, 2])).toEqual(FALLBACK_DEFAULTS);
    const r = resolveDefaults({
      hourly_rate: 40, margin_pct: 95, serving_style: 'wedding', round_to: 3,
      overhead_mode: 'monthly', overhead_monthly: 300, cakes_per_month: 10, extra: 'x',
    });
    expect(r.hourly_rate).toBe(40);
    expect(r.margin_pct).toBe(FALLBACK_DEFAULTS.margin_pct);
    expect(r.serving_style).toBe('wedding');
    expect(r.round_to).toBe(FALLBACK_DEFAULTS.round_to);
    expect(r.overhead_mode).toBe('monthly');
    expect(r.overhead_monthly).toBe(300);
    expect(r.cakes_per_month).toBe(10);
  });
});

describe('reading typed numbers', () => {
  it('reads thousands separators, a dollar sign, spaces and a decimal comma the way a baker means them', () => {
    expect(readNumber('1,000')).toBe(1000);
    expect(readNumber('12,500.50')).toBe(12500.5);
    expect(readNumber('1,234,567')).toBe(1234567);
    expect(readNumber('$40')).toBe(40);
    expect(readNumber(' $ 1,250 ')).toBe(1250);
    expect(readNumber('1 250')).toBe(1250);
    expect(readNumber('0,5')).toBe(0.5);
    expect(readNumber('1,5')).toBe(1.5);
    expect(readNumber('12,50')).toBe(12.5);
    expect(readNumber('30%')).toBe(30);
    expect(readNumber('.5')).toBe(0.5);
    expect(readNumber('8.')).toBe(8);
    expect(readNumber(14.5)).toBe(14.5);
  });

  it("won't guess at text it can't read with confidence", () => {
    for (const v of ['', '   ', 'abc', '12abc', '1.250,50', '1,2345', '1,,000', '10,00,000', '0,500', '00,500', '1 5', '12 50', '1 000,000', '1e3', '$', '-', null, undefined]) {
      expect(readNumber(v)).toBeNaN();
    }
  });

  it('flags unreadable text but not blanks', () => {
    expect(isUnreadable('')).toBe(false);
    expect(isUnreadable('  ')).toBe(false);
    expect(isUnreadable('1,000')).toBe(false);
    expect(isUnreadable(0)).toBe(false);
    expect(isUnreadable('ten')).toBe(true);
    expect(isUnreadable('1.250,50')).toBe(true);
  });

  it('prices "1,000", "$40" and "1,5" as $1,000, $40 and 1.5 hours, not $1, $0 and 1 hour', () => {
    const r = priceCake(base({
      ingredients: [{ name: 'Flowers', amount: '1,000' }],
      supplies: [{ name: 'Stand rental', amount: '$40' }],
      batchLabor: [{ name: 'Baking', hours: '1,5' }],
      orderLabor: [],
      hourlyRate: '$1,000',
      overheadPerCake: '1,20',
      deliveryFee: '1,200.00',
    }));
    expect(r.ingredientsCents).toBe(100_000);
    expect(r.suppliesCents).toBe(4_000);
    expect(r.laborHours).toBe(1.5);
    expect(r.laborCents).toBe(150_000);
    expect(r.overheadCents).toBe(120);
    expect(r.deliveryCents).toBe(120_000);
  });

  it('gives no price for unreadable text', () => {
    expect(errorsOf(outcomeOf(base({ supplies: [{ name: 'Board + box', amount: 'about 3' }] })))).toEqual(['bad_number']);
    // Only the overhead field in use is checked.
    expect(outcomeOf(base({ overheadMode: 'per_cake', overheadMonthly: 'n/a' })).ok).toBe(true);
    expect(errorsOf(outcomeOf(base({ overheadMode: 'monthly', overheadMonthly: 'n/a', cakesPerMonth: 4 })))).toEqual(['bad_number']);
  });
});

describe('package prices', () => {
  it('works a line out from the package: price ÷ size × used, to the cent', () => {
    expect(packageCents({ price: '6', size: '80', used: '18' })).toBe(135); // $6 × 18/80 = $1.35
    expect(packageCents({ price: '4.99', size: 12, used: 3 })).toBe(125); // 124.75¢ → 125¢
    expect(packageCents({ price: '6', size: '', used: '18' })).toBe(0);
    expect(packageCents({ price: '6', size: '5', used: '10' })).toBe(1200); // two bags' worth
    expect(lineCents({ name: 'Flour', amount: '99', pkg: { price: '6', size: '80', used: '18' } })).toBe(135);
  });

  it('counts package lines in the ingredient total and refuses unreadable package fields', () => {
    const r = priceCake(base({ ingredients: [{ name: 'Flour', amount: '', pkg: { price: '6', size: '80', used: '18' } }] }));
    expect(r.ingredientsCents).toBe(135);
    const bad = outcomeOf(base({ ingredients: [{ name: 'Flour', amount: '', pkg: { price: '6', size: 'a bag', used: '18' } }] }));
    expect(errorsOf(bad)).toEqual(['bad_number']);
  });
});

describe('delivery, setup, tax and deposit', () => {
  // base(): cost $161.26 at 0% margin, to the cent.
  it('leaves the old totals alone when none are given', () => {
    const r = priceCake(base({ deliveryFee: 20 }));
    expect(r.totalCents).toBe(16126 + 2000);
    expect(r.taxCents).toBe(0);
    expect(r.grandTotalCents).toBe(r.totalCents);
    expect(r.depositCents).toBe(0);
    expect(r.balanceCents).toBe(r.grandTotalCents);
  });

  it('charges delivery by the mile, both ways when asked', () => {
    const oneWay = priceCake(base({ deliveryMode: 'miles', deliveryMiles: '12.5', deliveryPerMile: '0.70', roundTrip: false }));
    expect(oneWay.deliveryCents).toBe(875);
    const both = priceCake(base({ deliveryMode: 'miles', deliveryMiles: '12.5', deliveryPerMile: '0.70', roundTrip: true, deliveryFee: 99 }));
    expect(both.deliveryCents).toBe(1750); // the flat fee is ignored in miles mode
  });

  it('taxes the cake and setup, and delivery only when asked', () => {
    const r = priceCake(base({ deliveryFee: 20, setupFee: '30', taxPct: '8.25' }));
    expect(r.setupCents).toBe(3000);
    expect(r.totalCents).toBe(16126 + 2000 + 3000);
    expect(r.taxCents).toBe(Math.round((16126 + 3000) * 0.0825)); // 1577.895 → 1578
    const withDelivery = priceCake(base({ deliveryFee: 20, setupFee: '30', taxPct: '8.25', taxDelivery: true }));
    expect(withDelivery.taxCents).toBe(Math.round((16126 + 3000 + 2000) * 0.0825));
    expect(withDelivery.grandTotalCents).toBe(withDelivery.totalCents + withDelivery.taxCents);
  });

  it('keeps tax rates to four decimals, like the invoice (8.875%)', () => {
    // $260 taxable × 8.875% = $23.075 → $23.08 (8.88% would be $23.09).
    const r = priceCake(base({ ingredients: [{ name: 'Cake', amount: '260' }], supplies: [], batchLabor: [], orderLabor: [], overheadPerCake: 0, taxPct: '8.875' }));
    expect(r.cakePriceCents).toBe(26000);
    expect(r.taxCents).toBe(2308);
  });

  it('works the deposit out from the total with tax', () => {
    const d = priceCake(base({ depositPct: '50', roundTo: 0 }));
    expect(d.depositCents).toBe(8063);
    expect(d.balanceCents).toBe(16126 - 8063);
  });

  it('agrees with the invoice when every line is taxed', () => {
    const r = priceCake(base({ marginPct: 30, quantity: 3, discount: '7.35', deliveryFee: 20, setupFee: 30, taxPct: '8.875', taxDelivery: true }));
    const inv = invoiceTotals(invoiceLines('Cake', r).map(l => l.quantity * l.unit_price), '8.875');
    expect([inv.subtotalCents, inv.taxCents, inv.totalCents]).toEqual([r.totalCents, r.taxCents, r.grandTotalCents]);
  });

  it('adds a setup line to the invoice', () => {
    const r = priceCake(base({ deliveryFee: 20, setupFee: 30 }));
    expect(invoiceLines('Custom cake', r).map(l => [l.description, l.unit_price, l.sort_order])).toEqual([
      ['Custom cake', 161.26, 0], ['Delivery', 20, 1], ['Setup', 30, 2],
    ]);
  });
});
