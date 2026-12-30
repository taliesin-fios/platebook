// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { HomeKitchenCard, HomeKitchenWarning } from './HomeKitchenCard';
import type { HomeKitchenSummary } from '../types';

const summary = (over: Partial<HomeKitchenSummary> = {}): HomeKitchenSummary => ({
  enabled: true,
  limits: { enabled: true, meals_per_day: 30, meals_per_week: 90, annual_sales: 110442 },
  date: '2026-12-30', week_start: '2026-12-28', week_end: '2027-01-03',
  day_meals: 12, week_meals: 75, year: 2026, year_sales: 120000,
  ...over,
});

const render = (s: HomeKitchenSummary) => renderToStaticMarkup(<MemoryRouter><HomeKitchenCard summary={s} /></MemoryRouter>);

describe('HomeKitchenCard', () => {
  it('shows each figure against its limit, with the status in words', () => {
    const html = render(summary());
    expect(html).toContain('Home kitchen limits');
    expect(html).toContain('Meals today');
    expect(html).toContain('Wednesday, Dec 30');
    expect(html).toContain('12 of 30');
    expect(html).toContain('Fine · 18 left');
    expect(html).toContain('Meals this week');
    expect(html).toContain('Mon, Dec 28 – Sun, Jan 3 (Monday to Sunday)');
    expect(html).toContain('75 of 90');
    expect(html).toContain('Getting close · 15 left');
    expect(html).toContain('Sales in 2026 so far');
    expect(html).toContain('$120,000 of $110,442');
    expect(html).toContain('Over the limit · $9,558 over');
    expect(html).toContain('doesn&#x27;t check legal compliance');
    expect(html).toContain('href="/settings#home-kitchen"');
  });

  it('gives each bar a text equivalent and keeps its value in range', () => {
    const html = render(summary());
    expect(html.match(/role="progressbar"/g)).toHaveLength(3);
    expect(html).toContain('aria-valuetext="12 of 30: Fine, 18 left"');
    expect(html).toContain('aria-valuetext="$120,000 of $110,442: Over the limit, $9,558 over"');
    expect(html).toContain('aria-valuenow="110442"');
    expect(html).toContain('aria-labelledby="home-kitchen-day-label"');
    expect(html).toContain('style="width:100%"');
    expect(html).toContain('style="width:40%"');
    expect(html).toContain('data-status="over"');
  });

  it('shows nothing while the limits are off', () => {
    expect(render(summary({ enabled: false }))).toBe('');
    expect(render(summary({ limits: null }))).toBe('');
  });
});

describe('HomeKitchenWarning', () => {
  it('lists the warnings and says saving still works', () => {
    const html = renderToStaticMarkup(<HomeKitchenWarning warnings={['This makes 31 meals on Wed, Dec 30, over your limit of 30 a day.']} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Over your home kitchen limit');
    expect(html).toContain('This makes 31 meals on Wed, Dec 30');
    expect(html).toContain('You can still save.');
  });

  it('renders nothing without warnings', () => {
    expect(renderToStaticMarkup(<HomeKitchenWarning warnings={[]} />)).toBe('');
  });
});
