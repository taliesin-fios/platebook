// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import PaidBanner, { paidBannerState, type SavedPayment } from './PaidBanner';

const payment = (over: Partial<SavedPayment> = {}): SavedPayment => ({
  paid_at: '2026-12-31 20:00:00', payment_method: 'check', payment_note: null, paid_online: false, ...over,
});
const render = (status: string, p: SavedPayment) => renderToStaticMarkup(
  <PaidBanner status={status} payment={p} timeZone="America/Los_Angeles" onEdit={() => {}} />,
);
const buttons = (html: string) => [...html.matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)].map(m => [m[1], m[2]]);

describe('paidBannerState', () => {
  it('shows a paid invoice with a date as recorded, one without as missing its date', () => {
    expect(paidBannerState('paid', payment())).toBe('recorded');
    expect(paidBannerState('paid', payment({ paid_at: null, payment_method: null }))).toBe('no_date');
    // A method alone doesn't date it.
    expect(paidBannerState('paid', payment({ paid_at: null }))).toBe('no_date');
    expect(paidBannerState('void', payment({ paid_at: null }))).toBeNull();
    expect(paidBannerState('sent', payment())).toBeNull();
    // An online payment always has Stripe's date.
    expect(paidBannerState('paid', payment({ paid_at: null, paid_online: true }))).toBeNull();
  });
});

describe('PaidBanner', () => {
  it('shows when and how it was paid, with Edit payment', () => {
    const html = render('paid', payment({ payment_note: '#1042' }));
    expect(html).toContain('Paid Dec 31, 2026 · Check');
    expect(html).toContain('#1042');
    expect(html).not.toContain('not counted');
    expect(buttons(html).map(b => b[1])).toEqual(['Edit payment']);
  });

  it('says an undated paid invoice is left out of Profit & Loss and offers to add the date', () => {
    const html = render('paid', payment({ paid_at: null, payment_method: null }));
    expect(html).toContain('Paid, date not recorded — not counted in Profit &amp; Loss');
    const b = buttons(html);
    expect(b.map(x => x[1])).toEqual(['Add payment date']);
    expect(b[0][0]).toContain('type="button"');
  });

  it('offers no change to an online payment, and shows nothing for other statuses', () => {
    const html = render('paid', payment({ payment_method: 'stripe', paid_online: true }));
    expect(html).toContain('Paid online: the date comes from Stripe.');
    expect(buttons(html)).toEqual([]);
    expect(render('void', payment())).toBe('');
  });

  it('keeps its buttons 44 px at phone width', () => {
    for (const p of [payment(), payment({ paid_at: null })]) {
      const [attrs] = buttons(render('paid', p))[0];
      expect(attrs).toContain('min-h-[44px]');
      expect(attrs).toContain('min-w-[44px]');
      expect(attrs).toContain('sm:min-h-0');
    }
  });
});
