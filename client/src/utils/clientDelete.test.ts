// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { deleteClientMessage } from './clientDelete';

const TODAY = '2026-12-11';

describe('deleteClientMessage', () => {
  it('mentions kept history only when nothing is booked ahead', () => {
    const msg = deleteClientMessage({ name: 'Jo', last_session_date: '2026-12-01' }, TODAY);
    expect(msg).toBe('Remove Jo from your client list? Their past sessions and invoices are kept.');
    expect(deleteClientMessage({ name: 'Jo', last_session_date: null }, TODAY)).not.toMatch(/booked/);
  });
  it('warns about a session today or later', () => {
    expect(deleteClientMessage({ name: 'Jo', last_session_date: TODAY }, TODAY)).toMatch(/booked for today/);
    expect(deleteClientMessage({ name: 'Jo', last_session_date: '2027-01-15' }, TODAY)).toMatch(/booked for a later date.*cancel it first/);
  });
  it('is empty with no client selected', () => {
    expect(deleteClientMessage(null, TODAY)).toBe('');
  });
});
