// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useSyncExternalStore } from 'react';

/**
 * True for a request that never reached the server (no signal, Wi-Fi off,
 * server unreachable): `fetch` rejects with a TypeError then. An HTTP error
 * (a 404, a 500) is a normal `Error` from `apiCall` and is not offline.
 */
export const isNetworkError = (err: unknown): boolean => err instanceof TypeError;

/** Statuses a proxy sends when the server behind it can't be reached. */
export const isUnreachableStatus = (status: number): boolean => status === 502 || status === 503 || status === 504;

const subscribe = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

/** Whether the browser thinks it has a connection (true on the server render). */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true);
}
