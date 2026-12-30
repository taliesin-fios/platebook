// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  CALIFORNIA_MEHKO_LIMITS_2026, NEW_SESSION_PREPARED_AT_HOME, isPreparedAtHome, limitStatus, limitWarnings,
  limitsDraftError, limitsDraftFrom, limitsPayload, mealsCounted, mealsServedError, mealsTowardLimits,
  editCostsHomeFields, newSessionHomeFields, turnOn, weekLabel,
} from './homeKitchen';
import type { HomeKitchenSummary } from '../types';

const summary = (over: Partial<HomeKitchenSummary> = {}): HomeKitchenSummary => ({
  enabled: true,
  limits: { enabled: true, meals_per_day: 30, meals_per_week: 90, annual_sales: 110442 },
  date: '2026-12-30', week_start: '2026-12-28', week_end: '2027-01-03',
  day_meals: 0, week_meals: 0, week_unmarked: 0, year: 2026, year_sales: 0,
  ...over,
});

describe('limitStatus', () => {
  it('is fine under 80%, getting close from 80% up to the limit, over past it', () => {
    expect(limitStatus(23, 30)).toBe('ok');
    expect(limitStatus(24, 30)).toBe('close');
    expect(limitStatus(30, 30)).toBe('close');
    expect(limitStatus(31, 30)).toBe('over');
    expect(limitStatus(88_354, 110_442)).toBe('close');
    expect(limitStatus(0, 90)).toBe('ok');
  });
});

describe('made in my home kitchen', () => {
  it('starts ticked on a new session and is sent only while the limits are on', () => {
    expect(NEW_SESSION_PREPARED_AT_HOME).toBe(true);
    const draft = { prepared_at_home: NEW_SESSION_PREPARED_AT_HOME, meals_served: '' };
    expect(newSessionHomeFields(true, draft)).toEqual({ prepared_at_home: true, meals_served: null });
    expect(newSessionHomeFields(true, { prepared_at_home: true, meals_served: '12' }))
      .toEqual({ prepared_at_home: true, meals_served: 12 });
    // Unticked: the meals input is hidden, so what's left in it isn't sent.
    expect(newSessionHomeFields(true, { prepared_at_home: false, meals_served: '12' }))
      .toEqual({ prepared_at_home: false, meals_served: null });
    // Limits off: left unmarked, whatever the draft says.
    expect(newSessionHomeFields(false, draft)).toEqual({ prepared_at_home: null, meals_served: null });
  });

  it('never sends a value left in the hidden meals input, even one the server would refuse', () => {
    const hidden = { prepared_at_home: false, meals_served: '5000' };
    expect(mealsServedError(hidden.meals_served)).not.toBeNull();
    expect(newSessionHomeFields(true, hidden).meals_served).toBeNull();
    expect(newSessionHomeFields(false, { prepared_at_home: true, meals_served: '5000' }).meals_served).toBeNull();
    // Editing costs: left out, so the saved value is kept.
    expect(editCostsHomeFields(true, 1, hidden)).toEqual({ prepared_at_home: false });
    expect(editCostsHomeFields(true, null, hidden)).toEqual({});
    expect('meals_served' in editCostsHomeFields(true, 0, hidden)).toBe(false);
  });

  it('saving costs keeps an unmarked session unmarked unless the chef ticks the box', () => {
    const unticked = { prepared_at_home: false, meals_served: '' };
    const ticked = { prepared_at_home: true, meals_served: '' };
    // Unmarked (null) opens unticked: saving as is sends no mark.
    expect(editCostsHomeFields(true, null, unticked)).toEqual({});
    expect(editCostsHomeFields(true, undefined, unticked)).toEqual({});
    // Ticked: marked Yes, with the meals (blank = count the servings).
    expect(editCostsHomeFields(true, null, ticked)).toEqual({ prepared_at_home: true, meals_served: null });
    expect(editCostsHomeFields(true, null, { prepared_at_home: true, meals_served: '7' }))
      .toEqual({ prepared_at_home: true, meals_served: 7 });
    // Already marked: the box's state is sent either way.
    expect(editCostsHomeFields(true, 0, unticked)).toEqual({ prepared_at_home: false });
    expect(editCostsHomeFields(true, 1, unticked)).toEqual({ prepared_at_home: false });
    expect(editCostsHomeFields(true, 0, ticked)).toEqual({ prepared_at_home: true, meals_served: null });
    expect(editCostsHomeFields(true, 1, { prepared_at_home: true, meals_served: '3' }))
      .toEqual({ prepared_at_home: true, meals_served: 3 });
    // Limits off: nothing about the home kitchen is sent.
    expect(editCostsHomeFields(false, 1, ticked)).toEqual({});
    expect(editCostsHomeFields(false, null, unticked)).toEqual({});
  });

  it('ticks the box only for sessions marked 1; unmarked (null) ones stay unticked', () => {
    expect(isPreparedAtHome(1)).toBe(true);
    expect(isPreparedAtHome(0)).toBe(false);
    expect(isPreparedAtHome(null)).toBe(false);
    expect(isPreparedAtHome(undefined)).toBe(false);
  });

  it('adds meals toward the limits only when made in the home kitchen', () => {
    expect(mealsTowardLimits(true, '', 4)).toBe(4);
    expect(mealsTowardLimits(true, '12', 4)).toBe(12);
    expect(mealsTowardLimits(false, '12', 4)).toBe(0);
    expect(mealsTowardLimits(false, null, 6)).toBe(0);
    // So an unticked session never warns.
    expect(limitWarnings(summary({ day_meals: 30 }), mealsTowardLimits(false, '50', 4))).toEqual([]);
    expect(limitWarnings(summary({ day_meals: 30 }), mealsTowardLimits(true, '1', 4))).toHaveLength(1);
  });
});

describe('meals', () => {
  it('counts meals served, or the servings when blank', () => {
    expect(mealsCounted('', 4)).toBe(4);
    expect(mealsCounted(' 20 ', 4)).toBe(20);
    expect(mealsCounted('0', 4)).toBe(0);
    expect(mealsCounted(null, 6)).toBe(6);
    expect(mealsCounted(12, 6)).toBe(12);
    expect(mealsCounted('junk', 6)).toBe(6);
    expect(mealsCounted(null, null)).toBe(0);
  });

  it('takes a blank or a whole number from 0 to 1,000', () => {
    expect(mealsServedError('')).toBeNull();
    expect(mealsServedError('0')).toBeNull();
    expect(mealsServedError('1000')).toBeNull();
    for (const bad of ['1001', '2.5', '-1', 'ten', '1e2']) {
      expect(mealsServedError(bad)).toBe('Meals served must be a whole number from 0 to 1,000');
    }
  });
});

describe('the Settings card', () => {
  it("turning on fills blank limits with California's 2026 figures and keeps typed ones", () => {
    const off = limitsDraftFrom(null);
    expect(off).toEqual({ enabled: false, meals_per_day: '', meals_per_week: '', annual_sales: '' });
    expect(turnOn(off)).toEqual({
      enabled: true,
      meals_per_day: String(CALIFORNIA_MEHKO_LIMITS_2026.meals_per_day),
      meals_per_week: String(CALIFORNIA_MEHKO_LIMITS_2026.meals_per_week),
      annual_sales: String(CALIFORNIA_MEHKO_LIMITS_2026.annual_sales),
    });
    expect(turnOn({ ...off, meals_per_day: '12' }).meals_per_day).toBe('12');
    expect(CALIFORNIA_MEHKO_LIMITS_2026).toEqual({ meals_per_day: 30, meals_per_week: 90, annual_sales: 110442 });
  });

  it('checks the limits only while on', () => {
    const on = turnOn(limitsDraftFrom(null));
    expect(limitsDraftError(on)).toBeNull();
    expect(limitsDraftError({ ...on, meals_per_day: '0' })).toMatch(/^Meals per day must be a whole number/);
    expect(limitsDraftError({ ...on, meals_per_day: '2.5' })).toMatch(/^Meals per day/);
    expect(limitsDraftError({ ...on, meals_per_week: '' })).toMatch(/^Meals per week/);
    expect(limitsDraftError({ ...on, annual_sales: '110,442' })).toMatch(/^Annual gross sales/);
    expect(limitsDraftError({ ...on, annual_sales: '110442.50' })).toBeNull();
    expect(limitsDraftError({ ...on, enabled: false, meals_per_day: 'x' })).toBeNull();
  });

  it('saves numbers, keeps limits when turned off, and sends nothing when never used', () => {
    const on = turnOn(limitsDraftFrom(null));
    expect(limitsPayload(on, null)).toEqual({ enabled: true, meals_per_day: 30, meals_per_week: 90, annual_sales: 110442 });
    const saved = limitsPayload(on, null)!;
    expect(limitsDraftFrom(saved)).toEqual(on);
    expect(limitsPayload({ ...on, enabled: false }, saved)).toEqual({ ...saved, enabled: false });
    expect(limitsPayload({ ...on, enabled: false, meals_per_day: 'x' }, saved)?.meals_per_day).toBeNull();
    expect(limitsPayload(limitsDraftFrom(null), null)).toBeUndefined();
  });
});

describe('limitWarnings', () => {
  it('warns only when saving goes over the day or week limit', () => {
    expect(limitWarnings(summary({ day_meals: 20, week_meals: 60 }), 10)).toEqual([]);
    expect(limitWarnings(summary({ day_meals: 20, week_meals: 60 }), 11)).toEqual([
      'This makes 31 meals on Wed, Dec 30, over your limit of 30 a day.',
    ]);
    expect(limitWarnings(summary({ day_meals: 0, week_meals: 85 }), 6)).toEqual([
      'This makes 91 meals in the week of Mon, Dec 28 – Sun, Jan 3, over your limit of 90 a week.',
    ]);
    expect(limitWarnings(summary({ day_meals: 29, week_meals: 89 }), 4)).toHaveLength(2);
  });

  it('says nothing while the limits are off or unknown', () => {
    expect(limitWarnings(null, 500)).toEqual([]);
    expect(limitWarnings(summary({ enabled: false }), 500)).toEqual([]);
    expect(limitWarnings(summary({ limits: null }), 500)).toEqual([]);
  });

  it('labels the Monday-to-Sunday week', () => {
    expect(weekLabel(summary())).toBe('Mon, Dec 28 – Sun, Jan 3');
  });
});
