// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  MAX_PREFILL_RECIPES, allergenAcknowledgementKey, bookButtonLabel, bookSessionPath, canBookFromQuote, duplicateQuote,
  duplicateQuoteBody, ownedRecipeIds, parseDateParam, parseId, parseSessionPrefill, quoteRecipeIds, sessionsOnDate,
} from './quoteBooking';
import { STARTING_QUOTE, toBody } from './eventQuote';
import type { QuoteDetail, QuoteInputs } from '../types';

const inputs = (courses: number[][], guests = 12): QuoteInputs => ({
  guests,
  courses: courses.map((ids, i) => ({ name: `Course ${i + 1}`, recipe_ids: ids, food_cost_per_guest: 5 })),
  labour_hours: 4, hourly_rate: 40, extras: [], travel_miles: 0, travel_rate: 0, margin_pct: 30,
  price_per_guest: null, round_to: 5, service_fee_pct: 0, tax_pct: 0, deposit_mode: 'percent', deposit_value: 25,
});

const quote = (over: Partial<{ client_id: number | null; event_date: string | null; courses: number[][]; guests: number }> = {}) => ({
  id: 7,
  client_id: 'client_id' in over ? over.client_id ?? null : 3,
  event_date: 'event_date' in over ? over.event_date ?? null : '2027-02-14',
  inputs: inputs(over.courses ?? [[11], [12, 13], []], over.guests),
});

const params = (q: string) => new URLSearchParams(q);

describe('canBookFromQuote and bookButtonLabel', () => {
  it('only an accepted quote offers a booking', () => {
    expect(canBookFromQuote('accepted')).toBe(true);
    for (const s of ['draft', 'sent', 'declined'] as const) expect(canBookFromQuote(s)).toBe(false);
  });

  it('says "another" once the client is booked that day', () => {
    expect(bookButtonLabel(0)).toBe('Book a session');
    expect(bookButtonLabel(1)).toBe('Book another session');
    expect(bookButtonLabel(2)).toBe('Book another session');
  });
});

describe('quoteRecipeIds and bookSessionPath', () => {
  it('lists the dishes course by course, each once', () => {
    expect(quoteRecipeIds(quote({ courses: [[5, 2], [2, 9], [5]] }))).toEqual([5, 2, 9]);
    expect(quoteRecipeIds(quote({ courses: [[], []] }))).toEqual([]);
  });

  it('carries the client, date, guests, dishes and quote', () => {
    expect(bookSessionPath(quote())).toBe('/sessions/new?client_id=3&date=2027-02-14&servings=12&recipes=11,12,13&quote=7');
  });

  it('leaves out what the quote doesn\u2019t have', () => {
    expect(bookSessionPath(quote({ client_id: null, event_date: null, courses: [[]] })))
      .toBe('/sessions/new?servings=12&quote=7');
  });

  it('round-trips through the wizard\u2019s parser', () => {
    const path = bookSessionPath(quote());
    expect(parseSessionPrefill(new URL(path, 'https://app.test').searchParams)).toEqual({
      clientId: '3', date: '2027-02-14', servings: 12, recipeIds: [11, 12, 13], quoteId: 7,
    });
  });

  it('caps the dishes it carries', () => {
    const many = Array.from({ length: MAX_PREFILL_RECIPES + 20 }, (_, i) => i + 1);
    const path = bookSessionPath(quote({ courses: [many] }));
    expect(parseSessionPrefill(new URL(path, 'https://app.test').searchParams).recipeIds).toHaveLength(MAX_PREFILL_RECIPES);
  });
});

describe('parseSessionPrefill', () => {
  it('reads nothing from an empty address', () => {
    expect(parseSessionPrefill(params(''))).toEqual({ clientId: '', date: '', servings: null, recipeIds: [], quoteId: null });
  });

  it('keeps the client and date links from a client\u2019s page and the calendar', () => {
    expect(parseSessionPrefill(params('client_id=42&date=2027-03-01'))).toMatchObject({ clientId: '42', date: '2027-03-01' });
  });

  it('ignores ids that aren\u2019t plain positive whole numbers', () => {
    for (const bad of ['0', '-3', '3.5', '3abc', ' 3', '1e3', '0x10', '', '99999999999999999999']) {
      expect(parseId(bad)).toBeNull();
    }
    expect(parseId('12')).toBe(12);
    expect(parseSessionPrefill(params('client_id=abc&quote=-1&servings=12ppl'))).toMatchObject({
      clientId: '', quoteId: null, servings: null,
    });
  });

  it('keeps the good dishes of a messy list, each once and in order', () => {
    expect(parseSessionPrefill(params('recipes=4,,x,9,4,-2,3.5,%20 7,12')).recipeIds).toEqual([4, 9, 7, 12]);
  });

  it('keeps servings above the session limit for the wizard to clamp and explain', () => {
    expect(parseSessionPrefill(params('servings=80')).servings).toBe(80);
  });

  it('takes only real calendar dates', () => {
    expect(parseDateParam('2027-02-28')).toBe('2027-02-28');
    expect(parseDateParam('2028-02-29')).toBe('2028-02-29');
    for (const bad of ['2027-02-29', '2027-13-01', '2027-00-10', '2027-1-5', '14/02/2027', '2027-02-14T10:00', 'tomorrow']) {
      expect(parseDateParam(bad)).toBe('');
    }
    expect(parseDateParam(null)).toBe('');
  });
});

describe('ownedRecipeIds', () => {
  it('drops dishes the account doesn\u2019t have (another account\u2019s, or removed)', () => {
    expect(ownedRecipeIds([4, 99, 9, 100], [{ id: 9 }, { id: 4 }, { id: 5 }])).toEqual({ kept: [4, 9], dropped: 2 });
    expect(ownedRecipeIds([], [{ id: 1 }])).toEqual({ kept: [], dropped: 0 });
  });
});

describe('sessionsOnDate', () => {
  const rows = [
    { id: 1, client_id: 3, session_date: '2027-02-14', status: 'Pending' as const },
    { id: 2, client_id: 3, session_date: '2027-02-14', status: 'Cancelled' as const },
    { id: 3, client_id: 3, session_date: '2027-02-15', status: 'Confirmed' as const },
    { id: 4, client_id: 8, session_date: '2027-02-14', status: 'Confirmed' as const },
    { id: 5, client_id: 3, session_date: '2027-02-14', status: 'Completed' as const },
  ];

  it('finds the client\u2019s sessions that day, cancelled ones left out', () => {
    expect(sessionsOnDate(rows, 3, '2027-02-14')).toEqual([1, 5]);
    expect(sessionsOnDate(rows, 3, '2027-02-16')).toEqual([]);
    expect(sessionsOnDate(rows, 8, '2027-02-14')).toEqual([4]);
  });

  it('finds none without a client, a date or a list', () => {
    expect(sessionsOnDate(rows, null, '2027-02-14')).toEqual([]);
    expect(sessionsOnDate(rows, 3, '')).toEqual([]);
    expect(sessionsOnDate(null, 3, '2027-02-14')).toEqual([]);
  });
});

describe('duplicateQuoteBody', () => {
  const saved = { client_id: 3, event_name: 'Anniversary dinner', event_date: '2027-02-14', message: 'Good for 30 days.', inputs: inputs([[11]]) };

  it('copies the quote as a new draft', () => {
    expect(duplicateQuoteBody({ ...saved })).toEqual({ ...saved, status: 'draft', event_name: 'Anniversary dinner (copy)' });
  });

  it('keeps the name within the limit, and a blank name blank', () => {
    expect(duplicateQuoteBody({ ...saved, event_name: 'x'.repeat(200) }).event_name).toHaveLength(200);
    expect(duplicateQuoteBody({ ...saved, event_name: '  ' }).event_name).toBe('');
  });

  it('cuts a long name by characters, never through an emoji', () => {
    // 194 characters, 196 UTF-16 units: a cut at 193 units would split the second cake.
    const name = duplicateQuoteBody({ ...saved, event_name: `${'x'.repeat(192)}\u{1F382}\u{1F382}` }).event_name;
    expect(name).toBe(`${'x'.repeat(192)}\u{1F382} (copy)`);
    expect(Array.from(name)).toHaveLength(200);
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

describe('duplicateQuote', () => {
  // An Accepted quote as saved, and the same form with changes not yet saved.
  const savedForm = {
    ...STARTING_QUOTE, clientId: '3', status: 'accepted' as const, eventName: 'Birthday dinner', eventDate: '2027-02-14', guests: '8',
  };
  const recorder = () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const call = async (url: string, method: 'POST', body: unknown) => {
      calls.push({ url, method, body });
      return { id: 99 } as QuoteDetail;
    };
    return { calls, call };
  };

  it('copies unsaved changes into the new draft with one POST, and never saves the original', async () => {
    const edited = { ...savedForm, eventName: 'Birthday dinner for 20', guests: '20' };
    expect(JSON.stringify(toBody(edited))).not.toBe(JSON.stringify(toBody(savedForm)));
    const { calls, call } = recorder();
    const copy = await duplicateQuote(toBody(edited)!, call);
    expect(copy.id).toBe(99);
    // No PUT to the original: the only request creates the copy.
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual(['POST /api/quotes']);
    expect(calls[0].body).toMatchObject({
      client_id: 3, status: 'draft', event_name: 'Birthday dinner for 20 (copy)', event_date: '2027-02-14', inputs: { guests: 20 },
    });
  });

  it('copies an unchanged quote as saved', async () => {
    const { calls, call } = recorder();
    await duplicateQuote(toBody(savedForm)!, call);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ status: 'draft', event_name: 'Birthday dinner (copy)', inputs: { guests: 8 } });
  });
});

describe('allergenAcknowledgementKey', () => {
  it('is empty when nothing conflicts', () => {
    expect(allergenAcknowledgementKey([])).toBe('');
    expect(allergenAcknowledgementKey([{ id: 1, conflicts: [] }])).toBe('');
  });

  it('stays the same for the same conflicts in any order', () => {
    expect(allergenAcknowledgementKey([{ id: 2, conflicts: ['Peanuts', 'Milk'] }, { id: 1, conflicts: ['Eggs'] }, { id: 3, conflicts: [] }]))
      .toBe(allergenAcknowledgementKey([{ id: 1, conflicts: ['eggs'] }, { id: 2, conflicts: ['milk', 'peanuts'] }]));
  });

  it('changes when a conflicting dish is added or dropped, or the allergens change', () => {
    const base = allergenAcknowledgementKey([{ id: 2, conflicts: ['Peanuts'] }]);
    expect(allergenAcknowledgementKey([{ id: 2, conflicts: ['Peanuts'] }, { id: 5, conflicts: ['Milk'] }])).not.toBe(base);
    expect(allergenAcknowledgementKey([{ id: 5, conflicts: ['Peanuts'] }])).not.toBe(base);
    expect(allergenAcknowledgementKey([{ id: 2, conflicts: ['Peanuts', 'Sesame'] }])).not.toBe(base);
  });
});
