// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ToastProvider } from '../components/Toast';
import QuoteBuilder from './QuoteBuilder';

const render = (url: string) => renderToStaticMarkup(
  <MemoryRouter initialEntries={[url]}>
    <ToastProvider>
      <Routes>
        <Route path="/quotes/:id" element={<QuoteBuilder />} />
      </Routes>
    </ToastProvider>
  </MemoryRouter>,
);

describe('QuoteBuilder', () => {
  it('a new quote starts with three courses and every field labelled', () => {
    const html = render('/quotes/new?client_id=4');
    expect(html).toContain('New event quote');
    for (const id of ['quote-client', 'quote-name', 'quote-date', 'quote-guests', 'quote-status', 'quote-hours',
      'quote-rate', 'quote-miles', 'quote-mile-rate', 'quote-margin', 'quote-own-price', 'quote-service',
      'quote-tax', 'quote-deposit', 'quote-message']) {
      expect(html).toContain(`id="${id}"`);
      expect(html).toMatch(new RegExp(`(for="${id}"|id="${id}"[^>]*aria-label=)`));
    }
    expect(html.match(/aria-label="Course \d name"/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Starter food cost per guest"');
    // Nothing to price yet: no total, and the guests are asked for.
    expect(html).toContain('data-testid="quote-per-guest">—<');
    expect(html).toContain('Enter the number of guests');
    // A new quote has nothing to delete or copy.
    expect(html).not.toContain('Delete quote');
    expect(html).not.toContain('Duplicate as a new draft');
    // Only an accepted quote books a session; a new one starts as a draft.
    expect(html).toContain('Make invoice draft');
    expect(html).not.toContain('Book a session');
    expect(html).not.toContain('Book another session');
  });

  it('a saved quote shows loading until it arrives', () => {
    expect(render('/quotes/12')).toContain('Loading…');
  });
});
