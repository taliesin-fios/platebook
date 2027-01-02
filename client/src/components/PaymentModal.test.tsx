// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import PaymentModal from './PaymentModal';

const noop = async () => {};
const render = () => renderToStaticMarkup(
  <PaymentModal
    title="Mark as paid?"
    message="A paid invoice is a record."
    initial={{ paid_on: '2027-01-02', payment_method: '', payment_note: '' }}
    today="2027-01-02"
    issueDate="2026-12-15"
    confirmLabel="Mark as Paid"
    onConfirm={noop}
    onCancel={() => {}}
  />,
);

describe('PaymentModal', () => {
  it('is a labelled dialog that describes itself', () => {
    const html = render();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const title = html.match(/aria-labelledby="([^"]+)"/)![1];
    expect(html).toContain(`id="${title}"`);
    expect(html).toMatch(new RegExp(`<h2 id="${title}"[^>]*>Mark as paid\\?</h2>`));
    const desc = html.match(/aria-describedby="([^"]+)"/)![1];
    expect(html).toContain(`id="${desc}"`);
  });

  it('asks for the date (today, not after it), the method and a note, each labelled', () => {
    const html = render();
    const fields = [...html.matchAll(/<label for="([^"]+)"[^>]*>([^<]+)/g)].map(m => [m[1], m[2].trim()]);
    expect(fields.map(f => f[1])).toEqual(['Date paid', 'Method', 'Note']);
    for (const [id] of fields) expect(html).toMatch(new RegExp(`<(input|select) [^>]*id="${id}"`));
    expect(html).toMatch(/<input [^>]*type="date"[^>]*value="2027-01-02"[^>]*max="2027-01-02"|<input [^>]*type="date"[^>]*max="2027-01-02"[^>]*value="2027-01-02"/);
    // No method is picked by default; Stripe isn't offered.
    expect(html).toContain('<option value="" selected="">Not recorded</option>');
    expect(html).toContain('<option value="check">Check</option>');
    expect(html).not.toContain('stripe');
    expect(html).toMatch(/<input [^>]*type="text"[^>]*maxLength="200"|maxlength="200"/);
  });

  it('has Cancel and the confirm button, which submits the form', () => {
    const html = render();
    const buttons = [...html.matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)].map(m => [m[1], m[2]]);
    expect(buttons.map(b => b[1])).toEqual(['Cancel', 'Mark as Paid']);
    expect(buttons[0][0]).toContain('type="button"');
    expect(buttons[1][0]).toContain('type="submit"');
    expect(buttons[1][0]).toContain('bg-green-dark');
    // Buttons and fields are 44 px tall by the app's base styles (index.css).
    expect(buttons.every(b => /\bpy-3\b/.test(b[0]))).toBe(true);
  });
});
