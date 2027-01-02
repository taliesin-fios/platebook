// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import html from '../../index.html?raw';
import { APP_NAME, APP_TAGLINE } from '../constants';
import { BACKGROUND_COLOR, ICONS, MANIFEST_PATH, THEME_COLOR, buildManifest } from './manifest';
import { APPLE_TOUCH_ICON, buildVersion, precacheList } from './vitePlugin';

describe('web app manifest', () => {
  it('names the product and opens the app', () => {
    const m = buildManifest();
    expect(m.name).toBe(APP_NAME);
    expect(m.short_name).toBe(APP_NAME);
    expect(m.description).toBe(APP_TAGLINE);
    expect(m.start_url).toBe('/');
    expect(m.display).toBe('standalone');
  });

  it('uses the design tokens’ colours (--color-navy, --color-warm-white), as index.html does', () => {
    expect(THEME_COLOR).toBe('#557550');
    expect(BACKGROUND_COLOR).toBe('#FBF8F1');
    expect(html).toContain(`<meta name="theme-color" content="${THEME_COLOR}" />`);
  });

  it('is linked from index.html with installable icons', () => {
    expect(html).toContain(`<link rel="manifest" href="${MANIFEST_PATH}" />`);
    expect(html).toContain(`<link rel="apple-touch-icon" href="${APPLE_TOUCH_ICON}" />`);
    expect(ICONS.some(i => i.sizes === '192x192')).toBe(true);
    expect(ICONS.some(i => i.sizes === '512x512' && i.purpose === 'any')).toBe(true);
    expect(ICONS.some(i => i.purpose === 'maskable')).toBe(true);
  });
});

describe('service worker build', () => {
  it('caches every built file plus the manifest and icons, but not itself, maps or link-preview images', () => {
    const list = precacheList(['index.html', 'assets/index-a1.js', 'assets/index-a1.js.map', 'assets/index-b2.css', 'assets/quote-c3.webp', 'assets/rethink-sans-d4.woff2', 'sw.js', 'manifest.webmanifest']);
    expect(list).toContain('/index.html');
    // The public website's pictures and font aren't the app's.
    expect(list.filter(f => /webp|woff2/.test(f))).toEqual([]);
    expect(list).toContain('/assets/index-a1.js');
    expect(list).toContain('/assets/index-b2.css');
    expect(list).toContain('/manifest.webmanifest');
    expect(list).toContain('/icons/icon-192.png');
    // iPhone's home-screen icon too, so an installed app has it offline.
    expect(list).toContain(APPLE_TOUCH_ICON);
    expect(list).not.toContain('/sw.js');
    expect(list).not.toContain('/assets/index-a1.js.map');
    expect(list).not.toContain('/og-image.png');
    expect(new Set(list).size).toBe(list.length);
  });

  it('changes version whenever the build’s files do', () => {
    expect(buildVersion(['/a-1.js'])).toBe(buildVersion(['/a-1.js']));
    expect(buildVersion(['/a-1.js'])).not.toBe(buildVersion(['/a-2.js']));
    expect(buildVersion(['x'])).toMatch(/^[0-9a-f]{8}$/);
  });
});
