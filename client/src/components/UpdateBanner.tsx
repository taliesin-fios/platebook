// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { APP_NAME } from '../constants';
import { applyUpdate, useUpdateReady } from '../pwa/register';

export function UpdateBannerView({ onReload }: { onReload: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-olive text-white px-4 py-2 text-xs sm:text-sm">
      <span className="flex-1 min-w-0">
        <strong className="font-semibold">A new version of {APP_NAME} is ready.</strong>{' '}
        Save anything you’re typing, then reload to use it.
      </span>
      <button type="button" onClick={onReload}
        className="shrink-0 rounded-lg bg-white/15 px-3 py-1 font-semibold hover:bg-white/25"
        style={{ minHeight: 'auto' }}>
        Reload
      </button>
    </div>
  );
}

/** Shown when a deploy's service worker is installed and waiting. */
export default function UpdateBanner() {
  return useUpdateReady() ? <UpdateBannerView onReload={applyUpdate} /> : null;
}
