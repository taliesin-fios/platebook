// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

const STYLESHEET = 'https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,600;0,700;1,400'
  + '&family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;1,9..40,400&display=swap';

/**
 * Loads the app's own fonts (Playfair Display, DM Sans) from Google Fonts,
 * once. Not in index.html: there it ran on the public website too, which has
 * its own self-hosted font, so every visitor's address went to Google and a
 * slow answer from it held up the first paint. The privacy page says this.
 */
export function loadAppFonts() {
  if (document.querySelector('link[data-app-fonts]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = STYLESHEET;
  link.dataset.appFonts = '';
  document.head.append(link);
}
