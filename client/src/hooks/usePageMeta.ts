// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect } from 'react';
import { APP_NAME } from '../constants';

/**
 * index.html's own title and description, which are the home page's: put back
 * when a page with its own closes. Keep in step with `client/index.html` and
 * `WELCOME` in `server-rs/src/page_meta.rs` (`metadata.test.ts` checks).
 */
export const DEFAULT_TITLE = `${APP_NAME} | Software for private chefs and home bakers`;
export const DEFAULT_DESCRIPTION = 'Clients, menus, grocery lists, quotes, invoices and profit in one web app, '
  + 'for private chefs and home bakers. Try the free cake price calculator, no account needed.';

/**
 * Sets the page's title and description while it's open. The server already
 * sends the same tags for link previews (`server-rs/src/page_meta.rs`), so the
 * values found on open may be this page's own, not the app's.
 */
export function usePageMeta(title: string, description: string) {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    document.title = title;
    if (meta) meta.content = description;
    return () => {
      document.title = DEFAULT_TITLE;
      if (meta) meta.content = DEFAULT_DESCRIPTION;
    };
  }, [title, description]);
}
