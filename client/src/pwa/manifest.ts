// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The web app manifest (`/manifest.webmanifest`), which makes the app
 * installable on a phone's home screen. Built from the product name in
 * `constants.ts` by `vitePlugin.ts`; the colours are the design tokens in
 * `index.css`'s `@theme` block: change them there and here together.
 */
import { APP_NAME, APP_TAGLINE } from '../constants';

/** `--color-navy`: the header and main buttons. */
export const THEME_COLOR = '#557550';
/** `--color-warm-white`: the page background, shown while the app opens. */
export const BACKGROUND_COLOR = '#FBF8F1';

export const MANIFEST_PATH = '/manifest.webmanifest';

/** Icons in `public/icons/` (drawn from `public/favicon.svg`). */
export const ICONS = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
] as const;

export function buildManifest() {
  return {
    id: '/',
    name: APP_NAME,
    short_name: APP_NAME,
    description: APP_TAGLINE,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: THEME_COLOR,
    background_color: BACKGROUND_COLOR,
    icons: ICONS,
  };
}
