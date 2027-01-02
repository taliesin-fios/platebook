// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import CookDaySheetButton, { OFFLINE_MESSAGE, printCookDaySheet } from './CookDaySheetButton';

const session = { id: 42, client_name: 'Morgan Lee', session_date: '2026-03-15' };

describe('CookDaySheetButton', () => {
  it('is a labelled, 44 px button', () => {
    const html = renderToStaticMarkup(<CookDaySheetButton session={session} onResult={() => {}} />);
    const [, attrs, label] = html.match(/<button ([^>]*)>([^<]*)<\/button>/) ?? [];
    expect(label).toBe('Print cook-day sheet');
    expect(attrs).toContain('type="button"');
    expect(attrs).toContain('min-h-[44px]');
    expect(attrs).not.toContain('disabled=""');
  });
});

describe('printCookDaySheet', () => {
  it('downloads the session’s sheet under a safe name', async () => {
    const download = vi.fn(async () => {});
    const r = await printCookDaySheet(session, { download, online: true });
    expect(download).toHaveBeenCalledWith('/api/sessions/42/cook-day/pdf', 'cook-day-2026-03-15-morgan-lee.pdf');
    expect(r.ok).toBe(true);
  });

  it('says plainly that it needs a connection, without trying, when offline', async () => {
    const download = vi.fn(async () => {});
    const r = await printCookDaySheet(session, { download, online: false });
    expect(download).not.toHaveBeenCalled();
    expect(r).toEqual({ ok: false, message: OFFLINE_MESSAGE });
    expect(OFFLINE_MESSAGE).toContain('needs a connection');
  });

  it('treats a failed request (no signal) as offline', async () => {
    const download = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    expect(await printCookDaySheet(session, { download, online: true })).toEqual({ ok: false, message: OFFLINE_MESSAGE });
  });

  it('passes on the server’s reason otherwise (a rate limit, a missing session)', async () => {
    const download = vi.fn(async () => { throw new Error('Too many PDF downloads'); });
    const r = await printCookDaySheet(session, { download, online: true });
    expect(r).toEqual({ ok: false, message: 'The cook-day sheet could not be made: Too many PDF downloads' });
  });
});
