// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { CONTACT_EMAIL, CONTACT_URL, INVITE_REQUEST_URL } from '../constants';
import Privacy from './Privacy';
import Welcome from './Welcome';

const status = vi.hoisted(() => ({ open: false, demo: false, invite_only: true, loading: false, failed: false }));
vi.mock('../hooks/useSignupOpen', () => ({ useSignupStatus: () => status }));
vi.mock('../components/TryDemoButton', () => ({ default: () => <button>Try the live demo</button> }));

const render = (page = <Welcome />) => renderToStaticMarkup(<MemoryRouter>{page}</MemoryRouter>);
const hero = (html: string) => html.slice(html.indexOf('<section class="site-hero"'), html.indexOf('<section class="site-butter"'));
const count = (html: string, text: string) => html.split(text).length - 1;

describe('home page', () => {
  beforeEach(() => { Object.assign(status, { open: false, demo: false, invite_only: true, loading: false, failed: false }); });

  it('asks for an invite on an invite-only server, with one button in the hero', () => {
    status.demo = true;
    const html = render();
    expect(hero(html)).toContain(`<a href="${INVITE_REQUEST_URL}" class="site-btn">Request an invite</a>`);
    expect(count(hero(html), 'site-btn')).toBe(1);
    expect(hero(html)).not.toContain('<button');
    expect(html).toContain('Free during the invite-only beta.');
    expect(html).toContain('Why is it invite-only?');
    expect(html).not.toContain('href="/signup"');
  });

  it('shows the same while the server has not answered yet', () => {
    Object.assign(status, { open: true, invite_only: false, loading: true });
    expect(hero(render())).toContain('Request an invite');
  });

  it('does not offer a sign-up when the check fails', () => {
    Object.assign(status, { open: true, invite_only: false, failed: true });
    expect(hero(render())).toContain('Request an invite');
  });

  it('offers an account where sign-up is open, and says nothing about a beta', () => {
    Object.assign(status, { open: true, invite_only: false });
    const html = render();
    expect(hero(html)).toMatch(/href="\/signup"[^>]*>Create an account</);
    expect(html).not.toMatch(/invite-only|beta|Request an invite/);
  });

  it('only offers sign-in where sign-up is closed', () => {
    status.invite_only = false;
    const html = render();
    expect(hero(html)).toMatch(/href="\/login"[^>]*>Sign in</);
    expect(html).not.toContain('href="/signup"');
  });

  it('offers the demo only where the server has one', () => {
    expect(render()).not.toContain('Try the live demo');
    status.demo = true;
    expect(render()).toContain('Try the live demo');
  });

  it('opens with a priced example cake', () => {
    const html = render();
    expect(html).toContain('$235.00');
    expect(html).toContain('$7.34');
  });

  it('describes its screens and links to privacy, data and contact', () => {
    const html = render();
    for (const img of html.match(/<img [^>]*>/g) ?? []) expect(img).toMatch(/ alt="/);
    expect([INVITE_REQUEST_URL, CONTACT_URL]).toEqual(Array(2).fill(`mailto:${CONTACT_EMAIL}`));
    for (const href of ['/privacy', '/privacy#your-data', '/cake-price-calculator', CONTACT_URL]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it('never calls the license open source or promises allergen detection', () => {
    for (const html of [render(), render(<Privacy />)]) {
      expect(html).toContain('not an open-source license');
      expect(html).not.toMatch(/detect|allergen/i);
      expect(html).not.toMatch(/Platebook/); // the product's old name, which is still in the repo's address in lower case
    }
  });
});
