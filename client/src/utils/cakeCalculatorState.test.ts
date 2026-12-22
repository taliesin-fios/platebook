// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { priceCake } from './cakePricing';
import {
  STARTING_STATE,
  fmtQuoteDate,
  parseSavedState,
  quoteLines,
  quoteText,
  stateServings,
  stateToInput,
} from './cakeCalculatorState';

describe('saved calculator state', () => {
  it('round-trips what was typed', () => {
    const s = { ...STARTING_STATE, hourlyRate: '30', taxPct: '8.25', roundTrip: false,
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
      labor: [null, { name: 'Baking', hours: 2 }],
      hourlyRate: { evil: true },
      roundTrip: 'yes',
    }));
    expect(s.tiers).toEqual(STARTING_STATE.tiers);
    expect(s.servingStyle).toBe('party');
    expect(s.roundTo).toBe(STARTING_STATE.roundTo);
    expect(s.ingredients).toEqual(STARTING_STATE.ingredients);
    expect(s.labor).toEqual([{ name: 'Baking', hours: '2' }]);
    expect(s.hourlyRate).toBe(STARTING_STATE.hourlyRate);
    expect(s.roundTrip).toBe(true);
  });
});

describe('servings', () => {
  it('uses the chart unless a count was typed', () => {
    expect(stateServings(STARTING_STATE)).toEqual({ servings: 20, chartServings: 20 });
    expect(stateServings({ ...STARTING_STATE, servingsOverride: '24' }).servings).toBe(24);
    expect(stateServings({ ...STARTING_STATE, servingsOverride: 'lots' }).servings).toBe(20);
  });
});

describe('customer quote', () => {
  const s = {
    ...STARTING_STATE,
    ingredients: [{ name: 'Cake', amount: '100' }],
    supplies: [],
    labor: [],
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

  it('shows the rates actually used, not over-cap typed ones', () => {
    const capped = { ...s, taxPct: '45', depositPct: '150' };
    const lines = quoteLines(capped, priceCake(stateToInput(capped)));
    expect(lines).toContainEqual(['Sales tax (30%)', '$30.00']);
    expect(lines).toContainEqual(['Deposit to book (100%)', '$150.00']);
  });

  it('reads the event date as a calendar date', () => {
    expect(fmtQuoteDate('2026-12-31')).toBe('December 31, 2026');
    expect(fmtQuoteDate('2026-13-01')).toBe('');
    expect(fmtQuoteDate('')).toBe('');
  });
});
