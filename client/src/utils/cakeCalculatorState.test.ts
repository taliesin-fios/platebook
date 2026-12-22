// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { type CakePricingInput, type CakePricingResult, priceCake as outcomeOf } from './cakePricing';
import {
  STARTING_STATE,
  fmtQuoteDate,
  parseSavedState,
  quoteLines,
  quoteText,
  stateServings,
  stateToInput,
} from './cakeCalculatorState';

/** The price, for inputs that have one. */
const priceCake = (input: CakePricingInput): CakePricingResult => {
  const r = outcomeOf(input);
  if (!r.ok) throw new Error(`no price: ${r.errors.join(', ')}`);
  return r;
};

describe('saved calculator state', () => {
  it('round-trips what was typed', () => {
    const s = { ...STARTING_STATE, hourlyRate: '30', taxPct: '8.25', roundTrip: false, batchYield: '6', quantity: '3', discount: '5',
      ingredients: [{ name: 'Flour', amount: '', pkg: { price: '6', size: '80', used: '18' } }] };
    expect(parseSavedState(JSON.stringify(s))).toEqual(s);
  });

  it('falls back to the starting values for anything missing or malformed', () => {
    expect(parseSavedState(null)).toEqual(STARTING_STATE);
    expect(parseSavedState('not json')).toEqual(STARTING_STATE);
    expect(parseSavedState('[1,2]')).toEqual(STARTING_STATE);
    const s = parseSavedState(JSON.stringify({
      tiers: [{ shape: 'hexagon', size: 8 }, { shape: 'round', size: 7 }],
      servingStyle: 'banquet',
      roundTo: 3,
      ingredients: 'flour',
      batchLabor: [null, { name: 'Baking', hours: 2 }],
      quantity: { evil: true },
      hourlyRate: { evil: true },
      roundTrip: 'yes',
    }));
    expect(s.tiers).toEqual(STARTING_STATE.tiers);
    expect(s.servingStyle).toBe('party');
    expect(s.roundTo).toBe(STARTING_STATE.roundTo);
    expect(s.ingredients).toEqual(STARTING_STATE.ingredients);
    expect(s.batchLabor).toEqual([{ name: 'Baking', hours: '2' }]);
    expect(s.orderLabor).toEqual(STARTING_STATE.orderLabor);
    expect(s.quantity).toBe('1');
    expect(s.hourlyRate).toBe(STARTING_STATE.hourlyRate);
    expect(s.roundTrip).toBe(true);
  });

  it('keeps the hours of a copy saved before batches, at the same price', () => {
    const s = parseSavedState(JSON.stringify({ labor: [{ name: 'Baking', hours: '2' }, { name: 'Decorating', hours: '3' }] }));
    expect(s.batchLabor).toEqual([]);
    expect(s.orderLabor).toHaveLength(2);
    expect(priceCake(stateToInput(s)).laborCents).toBe(12500);
  });
});

describe('servings', () => {
  it('uses the chart unless a count was typed', () => {
    expect(stateServings(STARTING_STATE)).toEqual({ servings: 20, chartServings: 20 });
    expect(stateServings({ ...STARTING_STATE, servingsOverride: '24' }).servings).toBe(24);
    expect(stateServings({ ...STARTING_STATE, servingsOverride: 'lots' }).servings).toBe(20);
    // It isn't priced on the chart's count, though: the field has to be fixed.
    expect(outcomeOf(stateToInput({ ...STARTING_STATE, servingsOverride: 'lots' }))).toEqual({ ok: false, errors: ['servings'] });
  });
});

describe('customer quote', () => {
  const s = {
    ...STARTING_STATE,
    ingredients: [{ name: 'Cake', amount: '100' }],
    supplies: [],
    batchLabor: [],
    orderLabor: [],
    marginPct: '0',
    roundTo: 0 as const,
    deliveryFee: '20',
    taxPct: '10',
    depositPct: '50',
  };
  const r = priceCake(stateToInput(s));

  it('shows the cake, what the customer pays and the deposit, never costs or margin', () => {
    expect(quoteLines(s, r)).toEqual([
      ['Custom cake: 8 in round, serves 20', '$100.00'],
      ['Delivery', '$20.00'],
      ['Sales tax (10%)', '$10.00'],
      ['Total', '$130.00'],
      ['Deposit to book (50%)', '$65.00'],
      ['Balance due', '$65.00'],
    ]);
    const text = quoteText(s, r, { businessName: ' Sweet Co ', customerName: 'Sam', eventDate: '2027-03-04' });
    expect(text).toBe([
      'Cake quote from Sweet Co', 'For: Sam', 'Event date: March 4, 2027', '',
      'Custom cake: 8 in round, serves 20: $100.00', 'Delivery: $20.00', 'Sales tax (10%): $10.00',
      'Total: $130.00', 'Deposit to book (50%): $65.00', 'Balance due: $65.00',
    ].join('\n'));
    expect(text).not.toMatch(/margin|profit|cost/i);
  });

  it('shows how many cakes, and the discount', () => {
    const many = { ...s, quantity: '3', deliveryFee: '', taxPct: '', depositPct: '', discount: '30' };
    // One $100 batch per cake: $300, less $30.
    expect(quoteLines(many, priceCake(stateToInput(many)))).toEqual([
      ['3 × Custom cake: 8 in round, serves 20 each', '$300.00'],
      ['Discount', '-$30.00'],
      ['Total', '$270.00'],
    ]);
  });

  it('reads the event date as a calendar date', () => {
    expect(fmtQuoteDate('2026-12-31')).toBe('December 31, 2026');
    expect(fmtQuoteDate('2026-13-01')).toBe('');
    expect(fmtQuoteDate('')).toBe('');
  });
});
