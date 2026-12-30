// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import type { QuoteDetail } from '../types';
import {
  type QuoteFormState,
  STARTING_QUOTE,
  fromDetail,
  isBadGuests,
  quoteErrors,
  quoteFilename,
  quoteText,
  toBody,
  toInputs,
} from './eventQuote';

const dinner: QuoteFormState = {
  ...STARTING_QUOTE,
  clientId: '7',
  eventName: '  Spring supper ',
  eventDate: '2027-04-17',
  guests: '12',
  courses: [
    { rowKey: 1, name: 'Starter', recipeIds: [3], foodCost: '4.50' },
    { rowKey: 2, name: 'Main', recipeIds: [], foodCost: '$11,25' },
    { rowKey: 3, name: 'Dessert', recipeIds: [], foodCost: '3' },
  ],
  labourHours: '6',
  hourlyRate: '45',
  extras: [{ rowKey: 4, description: 'Plate rentals', amount: '60' }, { rowKey: 5, description: '', amount: '' }],
  travelMiles: '20',
  travelRate: '0.70',
  marginPct: '30',
  roundTo: 5,
  serviceFeePct: '18%',
  taxPct: '8.75',
  depositValue: '25',
  message: 'Valid for two weeks. ',
};

describe('event quote form', () => {
  it('turns what the chef typed into the request body', () => {
    expect(quoteErrors(dinner)).toEqual([]);
    expect(toBody(dinner)).toEqual({
      client_id: 7,
      status: 'draft',
      event_name: 'Spring supper',
      event_date: '2027-04-17',
      message: 'Valid for two weeks.',
      inputs: {
        guests: 12,
        courses: [
          { name: 'Starter', recipe_ids: [3], food_cost_per_guest: 4.5 },
          { name: 'Main', recipe_ids: [], food_cost_per_guest: 11.25 },
          { name: 'Dessert', recipe_ids: [], food_cost_per_guest: 3 },
        ],
        labour_hours: 6,
        hourly_rate: 45,
        // The blank extra line is left out.
        extras: [{ description: 'Plate rentals', amount: 60 }],
        travel_miles: 20,
        travel_rate: 0.7,
        margin_pct: 30,
        price_per_guest: null,
        round_to: 5,
        service_fee_pct: 18,
        tax_pct: 8.75,
        deposit_mode: 'percent',
        deposit_value: 25,
      },
    });
  });

  it('blank fields are 0 and no client or date is null', () => {
    const body = toBody({ ...STARTING_QUOTE, guests: '4' });
    expect(body?.client_id).toBeNull();
    expect(body?.event_date).toBeNull();
    expect(body?.inputs.labour_hours).toBe(0);
    expect(body?.inputs.courses.map(c => c.food_cost_per_guest)).toEqual([0, 0, 0]);
  });

  it('says what has to be fixed, and sends nothing until it is', () => {
    const cases: [Partial<QuoteFormState>, string][] = [
      [{ guests: '' }, 'guests'],
      [{ guests: '2.5' }, 'guests'],
      [{ guests: '10001' }, 'guests'],
      [{ courses: [{ rowKey: 1, name: 'Main', recipeIds: [], foodCost: 'ten' }] }, 'food_cost'],
      [{ hourlyRate: '-5' }, 'labour'],
      [{ extras: [{ rowKey: 1, description: 'Chairs', amount: 'abc' }] }, 'extras'],
      [{ travelRate: 'x' }, 'travel'],
      [{ marginPct: '95' }, 'margin'],
      [{ marginPct: '' }, 'margin'],
      [{ pricePerGuest: 'free' }, 'price_per_guest'],
      [{ serviceFeePct: '60' }, 'service_fee'],
      [{ taxPct: '31' }, 'tax'],
      [{ depositValue: '120' }, 'deposit'],
      [{ depositMode: 'amount', depositValue: '-1' }, 'deposit'],
    ];
    for (const [patch, error] of cases) {
      const s = { ...dinner, ...patch };
      expect(quoteErrors(s), JSON.stringify(patch)).toEqual([error]);
      expect(toInputs(s)).toBeNull();
      expect(toBody(s)).toBeNull();
    }
  });

  it('an own price per guest stands in for the margin', () => {
    const s = { ...dinner, marginPct: '', pricePerGuest: '85' };
    expect(quoteErrors(s)).toEqual([]);
    expect(toInputs(s)).toMatchObject({ margin_pct: 0, price_per_guest: 85 });
  });

  it('a fixed deposit is dollars and may be more than 100', () => {
    const s: QuoteFormState = { ...dinner, depositMode: 'amount', depositValue: '1,500' };
    expect(toInputs(s)).toMatchObject({ deposit_mode: 'amount', deposit_value: 1500 });
  });

  it('checks guests as whole numbers', () => {
    expect(isBadGuests('1')).toBe(false);
    expect(isBadGuests('1,000')).toBe(false);
    expect(isBadGuests('0')).toBe(true);
    expect(isBadGuests('')).toBe(true);
  });
});

const detail: QuoteDetail = {
  id: 9,
  client_id: 7,
  client_name: 'Avery Host',
  status: 'sent',
  event_name: 'Spring supper',
  event_date: '2027-04-17',
  message: 'Valid for two weeks.',
  inputs: {
    guests: 12,
    courses: [
      { name: 'Starter', recipe_ids: [3], food_cost_per_guest: 4.5 },
      { name: 'Main', recipe_ids: [], food_cost_per_guest: 11.25 },
    ],
    labour_hours: 6, hourly_rate: 45,
    extras: [{ description: 'Plate rentals', amount: 60 }],
    travel_miles: 20, travel_rate: 0.7,
    margin_pct: 30, price_per_guest: null, round_to: 5,
    service_fee_pct: 18, tax_pct: 8.75, deposit_mode: 'percent', deposit_value: 25,
  },
  pricing: {
    guests: 12, food_per_guest_cents: 1575, food_cents: 18900, labour_cents: 27000, cost_cents: 45900,
    cost_per_guest_cents: 3825, suggested_per_guest_cents: 5500, per_guest_cents: 5500, custom_price: false,
    menu_cents: 66000, profit_cents: 20100, margin_pct: 30.5, markup_pct: 43.8, service_fee_cents: 11880,
    extras_cents: 6000, travel_cents: 1400, subtotal_cents: 85280, tax_cents: 7462, total_cents: 92742,
    total_per_guest_cents: 7729, deposit_cents: 23186, balance_cents: 69556, materials_cents: 24900,
    effective_hourly_cents: 7850, warnings: [],
  },
  recipes: [{ id: 3, name: 'Spring pea soup' }],
  invoice: null,
  created_at: '2026-12-30 10:00:00',
  updated_at: '2026-12-30 10:00:00',
};

describe('a saved quote', () => {
  it('fills the form and saves back the same body', () => {
    const form = fromDetail(detail);
    expect(form).toMatchObject({ clientId: '7', status: 'sent', guests: '12', pricePerGuest: '', depositValue: '25' });
    expect(form.courses[0]).toEqual({ rowKey: expect.any(Number), name: 'Starter', recipeIds: [3], foodCost: '4.5' });
    // Every row has its own key (React keys), and none is sent.
    const keys = [...form.courses, ...form.extras].map(r => r.rowKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(JSON.stringify(toBody(form))).not.toContain('rowKey');
    expect(toBody(form)).toEqual({
      client_id: 7, status: 'sent', event_name: 'Spring supper', event_date: '2027-04-17',
      message: 'Valid for two weeks.', inputs: detail.inputs,
    });
  });

  it('empty amounts come back as blank fields', () => {
    const form = fromDetail({ ...detail, inputs: { ...detail.inputs, travel_miles: 0, travel_rate: 0, tax_pct: 0 } });
    expect([form.travelMiles, form.travelRate, form.taxPct]).toEqual(['', '', '']);
  });

  it('names its PDF like the server', () => {
    expect(quoteFilename(detail)).toBe('quote-spring-supper-2027-04-17.pdf');
    expect(quoteFilename({ event_name: '', client_name: 'Avery Host', event_date: null })).toBe('quote-avery-host.pdf');
    expect(quoteFilename({ event_name: '&&', client_name: null, event_date: null })).toBe('quote-event.pdf');
  });

  it('copies as text without the chef\u2019s costs', () => {
    const text = quoteText(detail, 'Saffron & Thyme');
    expect(text).toBe([
      'Saffron & Thyme',
      'Quote: Spring supper, Saturday, April 17, 2027 (12 guests)',
      'Prepared for Avery Host',
      '',
      'Menu',
      'Starter: Spring pea soup',
      'Main',
      '',
      'Menu: 12 \u00d7 $55.00 = $660.00',
      'Service fee (18%): $118.80',
      'Plate rentals: $60.00',
      'Travel: $14.00',
      'Subtotal: $852.80',
      'Tax (8.75%): $74.62',
      'Total: $927.42 ($77.29 a guest)',
      'Deposit to book: $231.86, then $695.56',
      '',
      'Valid for two weeks.',
    ].join('\n'));
    expect(text).not.toMatch(/margin|profit|\$459\.00|\$270\.00/i);
  });
});
