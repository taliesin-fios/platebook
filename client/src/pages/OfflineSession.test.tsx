// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { OfflineHome, OfflineSessionView, sessionIdFromPath, type OfflineTab } from './OfflineSession';
import OfflineBanner, { lastSawLabel } from '../components/OfflineBanner';
import { UpdateBannerView } from '../components/UpdateBanner';
import { APP_NAME } from '../constants';
import { SNAPSHOT_VERSION, type SessionSnapshot } from '../offline/snapshotStore';

// 3:42 pm on Dec 30 in the test machine's own time zone.
const SAVED = new Date(2026, 11, 30, 15, 42).getTime();
const SAME_DAY = new Date(2026, 11, 30, 18, 5).getTime();
const NEXT_DAY = new Date(2026, 11, 31, 9, 0).getTime();

const snapshot = (over: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  key: '7:5', version: SNAPSHOT_VERSION, accountId: 7, sessionId: 5,
  savedAt: SAVED, grocerySavedAt: SAVED, expiresAt: SAVED + 1e9,
  session: {
    id: 5, client_name: 'Rivera Household', session_date: '2026-12-31', session_time: '17:00',
    session_window_hours: 4, serving_size: 4, status: 'Confirmed', chef_notes: 'Gate code 1234',
    dishes: [{ id: 11, name: 'Harvest Stew', category: 'Soup', prep_time_min: 20, cook_time_min: 40, session_fit: 'Great' }],
  },
  grocery: [
    { ingredient_name: 'carrots', total_quantity: '2 cups', store_section: 'Produce', source_dishes: ['Harvest Stew'], is_checked: 0 },
    { ingredient_name: 'stock', total_quantity: '1 qt', store_section: 'Pantry & Dry Goods', source_dishes: ['Harvest Stew'], is_checked: 1 },
  ],
  ...over,
});

const render = (s: SessionSnapshot, tab: OfflineTab = 'overview') => renderToStaticMarkup(
  <MemoryRouter><OfflineSessionView snapshot={s} initialTab={tab} now={SAME_DAY} /></MemoryRouter>,
);

describe('offline banner', () => {
  it('says when the copy on screen was saved', () => {
    expect(lastSawLabel(SAVED, SAME_DAY)).toBe('3:42 PM');
    expect(lastSawLabel(SAVED, NEXT_DAY)).toBe('3:42 PM on Wed, Dec 30');
    const html = renderToStaticMarkup(<OfflineBanner savedAt={SAVED} now={SAME_DAY} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Offline — showing what you last saw at 3:42 PM.');
    expect(html).toContain('read-only until you’re back online');
  });
});

describe('a saved session, offline', () => {
  it('shows the details, read-only, with the banner', () => {
    const html = render(snapshot());
    expect(html).toContain('Offline — showing what you last saw at 3:42 PM.');
    expect(html).toContain('Rivera Household');
    expect(html).toContain('Thursday, December 31');
    expect(html).toContain('5:00 PM');
    expect(html).toContain('Harvest Stew');
    expect(html).toContain('Gate code 1234');
    // Nothing to edit, send or delete.
    for (const action of ['Mark as Completed', 'Edit costs', 'Delete Session', 'Email', 'Regenerate', 'Uncheck All', '<textarea', '<input']) {
      expect(html).not.toContain(action);
    }
  });

  it('shows the grocery list by store section, ticked items last, and says ticking needs a connection', () => {
    const html = render(snapshot({ grocerySavedAt: new Date(2026, 11, 30, 16, 10).getTime() }), 'grocery');
    expect(html).toContain('Offline — showing what you last saw at 4:10 PM.');
    expect(html).toContain('Ticking items off needs a connection');
    expect(html).toContain('Produce');
    expect(html).toContain('carrots');
    expect(html).toContain('Ticked off: </span>stock');
    expect(html.indexOf('Produce')).toBeLessThan(html.indexOf('Pantry &amp; Dry Goods'));
    expect(html).not.toContain('<button aria-label="Mark');
  });

  it('says so when the grocery list was never opened online', () => {
    const html = render(snapshot({ grocery: null, grocerySavedAt: null }), 'grocery');
    expect(html).toContain('grocery list wasn’t saved on this device while online');
    expect(html).toContain('Offline — showing what you last saw at 3:42 PM.');
  });

  it('shows the prep timeline', () => {
    const html = render(snapshot(), 'timeline');
    expect(html).toContain('Begin Harvest Stew prep (20 min active)');
  });
});

describe('other pages, offline', () => {
  it('says the page needs a connection and lists what is saved', () => {
    const html = renderToStaticMarkup(<MemoryRouter><OfflineHome saved={[snapshot()]} now={SAME_DAY} /></MemoryRouter>);
    expect(html).toContain('You’re offline');
    expect(html).toContain('This page needs a connection.');
    expect(html).toContain('href="/sessions/5"');
    expect(html).toContain('Rivera Household · Thu, Dec 31');
    expect(html).toContain('Saved at 3:42 PM · with its grocery list');
  });

  it('labels sessions saved ahead from the Dashboard with when they were saved', () => {
    const html = renderToStaticMarkup(<MemoryRouter><OfflineHome
      saved={[snapshot({ key: '7:6', sessionId: 6, prefetched: true, savedAt: new Date(2026, 11, 30, 9, 5).getTime() }), snapshot()]}
      now={SAME_DAY} /></MemoryRouter>);
    expect(html).toContain('href="/sessions/6"');
    expect(html).toContain('Saved ahead at 9:05 AM · with its grocery list');
    expect(html).toContain('Saved at 3:42 PM · with its grocery list');
  });

  it('says a session saved ahead is a saved copy, not what the chef last saw', () => {
    const html = render(snapshot({ prefetched: true }));
    expect(html).toContain('Offline — showing the copy saved ahead at 3:42 PM.');
    expect(html).not.toContain('what you last saw');
    expect(html).toContain('Gate code 1234');
  });

  it('explains an unsaved session, and an empty device', () => {
    const missing = renderToStaticMarkup(<MemoryRouter><OfflineHome saved={[]} missing /></MemoryRouter>);
    expect(missing).toContain('This session isn’t saved on this device');
    expect(missing).toContain('No sessions are saved yet.');
    expect(missing).toContain('today’s and tomorrow’s');
  });

  it('finds the session in a path', () => {
    expect(sessionIdFromPath('/sessions/12')).toBe(12);
    expect(sessionIdFromPath('/sessions/12/')).toBe(12);
    expect(sessionIdFromPath('/sessions/new')).toBeNull();
    expect(sessionIdFromPath('/clients/12')).toBeNull();
  });
});

describe('trying the connection again', () => {
  it('offers "Try again" on a saved session and the offline page when the app can re-check', () => {
    const retry = () => {};
    const session = renderToStaticMarkup(<MemoryRouter><OfflineSessionView snapshot={snapshot()} now={SAME_DAY} onRetry={retry} /></MemoryRouter>);
    expect(session).toContain('>Try again</button>');
    const home = renderToStaticMarkup(<MemoryRouter><OfflineHome saved={[]} onRetry={retry} /></MemoryRouter>);
    expect(home).toContain('>Try again</button>');
    // The status line is the banner's text alone, not the button.
    const banner = renderToStaticMarkup(<OfflineBanner savedAt={SAVED} now={SAME_DAY} onRetry={retry} />);
    expect(banner.indexOf('role="status"')).toBeLessThan(banner.indexOf('Offline — showing'));
    expect(banner.indexOf('</span>')).toBeLessThan(banner.indexOf('Try again'));
  });

  it('has no button without one', () => {
    expect(render(snapshot())).not.toContain('Try again');
    expect(renderToStaticMarkup(<MemoryRouter><OfflineHome saved={[]} /></MemoryRouter>)).not.toContain('Try again');
  });
});

describe('update banner', () => {
  it('offers a reload when a new version is ready', () => {
    const html = renderToStaticMarkup(<UpdateBannerView onReload={() => {}} />);
    expect(html).toContain(`A new version of ${APP_NAME} is ready.`);
    expect(html).toContain('>Reload</button>');
  });
});
