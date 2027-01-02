// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { zonedDateStrOffset } from './dateUtils';
import {
  INVOICE_FILTERS, LIST_LOAD_FAILED, LIST_SIGNED_OUT, copyReminderButton, daysOverdue, fetchInvoiceList, greetingName, invoiceFilterFromParam, invoiceListView,
  overdueLabel, reminderText,
} from './invoiceOverdue';

describe('invoiceFilterFromParam', () => {
  it('opens the filter a ?status= link names, overdue included', () => {
    expect(invoiceFilterFromParam('overdue')).toBe('overdue');
    expect(invoiceFilterFromParam('sent')).toBe('sent');
    expect(INVOICE_FILTERS).toContain('overdue');
  });

  it('falls back to all for anything else', () => {
    for (const v of [null, undefined, '', 'OVERDUE', 'late', 'all']) expect(invoiceFilterFromParam(v)).toBe('all');
  });
});

describe('daysOverdue', () => {
  it('counts from the day after the due date, only for a sent invoice', () => {
    expect(daysOverdue('2026-12-10', 'sent', '2026-12-11')).toBe(1);
    expect(daysOverdue('2026-12-01', 'sent', '2026-12-11')).toBe(10);
    // Due today, or later: not overdue yet (the server's `due_date < today`).
    expect(daysOverdue('2026-12-11', 'sent', '2026-12-11')).toBeNull();
    expect(daysOverdue('2026-12-20', 'sent', '2026-12-11')).toBeNull();
  });

  it('is null for a draft, paid or void invoice, or one with no due date', () => {
    for (const status of ['draft', 'paid', 'void', null]) {
      expect(daysOverdue('2026-12-01', status, '2026-12-11')).toBeNull();
    }
    expect(daysOverdue(null, 'sent', '2026-12-11')).toBeNull();
    expect(daysOverdue('', 'sent', '2026-12-11')).toBeNull();
    expect(daysOverdue('soon', 'sent', '2026-12-11')).toBeNull();
  });

  it('counts calendar days across months, years, leap days and clock changes', () => {
    expect(daysOverdue('2026-12-31', 'sent', '2027-01-01')).toBe(1);
    expect(daysOverdue('2028-02-28', 'sent', '2028-03-01')).toBe(2);
    // US clocks go forward on Mar 8, 2026: still whole days.
    expect(daysOverdue('2026-03-07', 'sent', '2026-03-09')).toBe(2);
    expect(daysOverdue('2026-01-01', 'sent', '2027-01-01')).toBe(365);
  });

  it('uses the account’s today at the edges of the day', () => {
    // 4:30 am UTC on Dec 12 is still Dec 11 (8:30 pm) in Los Angeles.
    const evening = new Date('2026-12-12T04:30:00Z');
    const la = zonedDateStrOffset('America/Los_Angeles', 0, evening);
    expect(daysOverdue('2026-12-11', 'sent', la)).toBeNull();
    expect(daysOverdue('2026-12-10', 'sent', la)).toBe(1);
    // The same instant is already Dec 12 on a UTC clock, and later still east of it.
    expect(daysOverdue('2026-12-11', 'sent', zonedDateStrOffset('UTC', 0, evening))).toBe(1);
    expect(daysOverdue('2026-12-11', 'sent', zonedDateStrOffset('Pacific/Kiritimati', 0, evening))).toBe(1);
  });
});

describe('overdueLabel', () => {
  it('says one day or many', () => {
    expect(overdueLabel(1)).toBe('1 day overdue');
    expect(overdueLabel(12)).toBe('12 days overdue');
  });
});

describe('reminderText', () => {
  const base = {
    clientName: 'Maria Okoro',
    invoiceNumber: 'INV-0012',
    amountDue: 1240.5,
    dueDate: '2026-12-10',
    link: 'https://app.example.test/invoice/12?token=abc',
    signOff: 'Fig & Thyme Kitchen',
  };

  it('is a short, polite note with the first name, number, amount, due date and link', () => {
    expect(reminderText(base)).toBe([
      'Hi Maria,',
      '',
      'Just a friendly reminder that invoice INV-0012 for $1,240.50 was due on December 10, 2026. You can view it here:',
      'https://app.example.test/invoice/12?token=abc',
      '',
      "If you've already paid, thank you, and please ignore this note.",
      '',
      'Thank you,',
      'Fig & Thyme Kitchen',
    ].join('\n'));
  });

  it('greets "there" without a client name and leaves out a missing sign-off', () => {
    const text = reminderText({ ...base, clientName: '  ', signOff: null });
    expect(text.startsWith('Hi there,\n')).toBe(true);
    expect(text.endsWith('Thank you,')).toBe(true);
  });

  it('writes the amount with thousands separators', () => {
    expect(reminderText({ ...base, amountDue: '12345.6' })).toContain('for $12,345.60 was due');
    expect(reminderText({ ...base, amountDue: 1000000 })).toContain('for $1,000,000.00 was due');
    expect(reminderText({ ...base, amountDue: 999.99 })).toContain('for $999.99 was due');
  });

  it('greets a household, a business or a titled name by the whole name', () => {
    expect(reminderText({ ...base, clientName: 'Okoro Household' }).startsWith('Hi Okoro Household,\n')).toBe(true);
    expect(reminderText({ ...base, clientName: 'Dr. Maria Okoro' }).startsWith('Hi Dr. Maria Okoro,\n')).toBe(true);
    expect(reminderText({ ...base, clientName: 'The Okoro Family' }).startsWith('Hi Okoro Family,\n')).toBe(true);
    expect(reminderText({ ...base, clientName: 'Acme Inc.' }).startsWith('Hi Acme Inc,\n')).toBe(true);
  });

  it('greets "Last, First" by the given name and an initial by the whole name', () => {
    expect(reminderText({ ...base, clientName: 'Okoro, Maria' }).startsWith('Hi Maria,\n')).toBe(true);
    expect(reminderText({ ...base, clientName: 'J Okoro' }).startsWith('Hi J Okoro,\n')).toBe(true);
    expect(reminderText({ ...base, clientName: 'Maria and Sam Okoro' }).startsWith('Hi Maria and Sam Okoro,\n')).toBe(true);
  });

  it('rounds the amount to cents like the server and copes with a missing due date', () => {
    const text = reminderText({ ...base, amountDue: '99.995', dueDate: null });
    expect(text).toContain('invoice INV-0012 for $100.00 is still open. You can view it here:');
  });
});

describe('greetingName', () => {
  it.each([
    // A person: the first name.
    ['  Maria   Okoro ', 'Maria'],
    ['Maria', 'Maria'],
    ['Maria,', 'Maria'],
    ['Maria Okoro.', 'Maria'],
    ['Drew', 'Drew'],
    ['Msimang', 'Msimang'],
    ['Drew Okoro', 'Drew'],
    ['Msimang Okoro', 'Msimang'],
    ['Inca Familyname', 'Inca'],
    ['Andrew Sandoval', 'Andrew'],
    ['Cole Cooper', 'Cole'],
    // "Last, First": the given name after the comma.
    ['Okoro, Maria', 'Maria'],
    ['Okoro, Maria J.', 'Maria'],
    ['Okoro,  Maria', 'Maria'],
    ['Okoro, J.', 'J. Okoro'],
    ['Okoro, Dr. Maria', 'Dr. Maria Okoro'],
    // A title or an initial: the whole name.
    ['Dr. Maria Okoro', 'Dr. Maria Okoro'],
    ['Dr Maria Okoro', 'Dr Maria Okoro'],
    ['  Dr.   Maria Okoro ', 'Dr. Maria Okoro'],
    ['MR Sam Okoro', 'MR Sam Okoro'],
    ['Mrs. Okoro', 'Mrs. Okoro'],
    ['Ms Okoro', 'Ms Okoro'],
    ['Mx. Sam Okoro', 'Mx. Sam Okoro'],
    ['Prof. Maria Okoro', 'Prof. Maria Okoro'],
    ['Rev Sam Okoro', 'Rev Sam Okoro'],
    ['Sir Sam Okoro', 'Sir Sam Okoro'],
    ['Dame Maria Okoro', 'Dame Maria Okoro'],
    ['Fr. Sam Okoro', 'Fr. Sam Okoro'],
    ['J. Okoro', 'J. Okoro'],
    ['J Okoro', 'J Okoro'],
    ['J Okoro.', 'J Okoro'],
    // A couple: the whole name.
    ['Maria and Sam Okoro', 'Maria and Sam Okoro'],
    ['Maria AND Sam', 'Maria AND Sam'],
    ['Maria & Sam', 'Maria & Sam'],
    ['Maria & Sam Okoro', 'Maria & Sam Okoro'],
    ['Maria&Sam', 'Maria&Sam'],
    // A household: the whole name, without a leading "The".
    ['Okoro Household', 'Okoro Household'],
    ['okoro household', 'okoro household'],
    ['The Okoro Family', 'Okoro Family'],
    ['the Okoro household.', 'Okoro household'],
    // A business: the whole name, trailing punctuation trimmed.
    ['Fig & Thyme LLC', 'Fig & Thyme LLC'],
    ['Fig & Thyme, LLC', 'Fig & Thyme, LLC'],
    ['Acme Inc.', 'Acme Inc'],
    ['Acme Corp', 'Acme Corp'],
    ['Acme Ltd', 'Acme Ltd'],
    ['Acme Co', 'Acme Co'],
    ['Acme Co.', 'Acme Co'],
    ['Acme Company', 'Acme Company'],
    ['Okoro Catering', 'Okoro Catering'],
    ['Bright Day Events', 'Bright Day Events'],
    ['Okoro Group', 'Okoro Group'],
    ['The Okoro Group', 'Okoro Group'],
    // No name.
    ['', ''],
    ['   ', ''],
  ])('greets %j as %j', (name, expected) => {
    expect(greetingName(name)).toBe(expected);
  });

  it('is empty without a name', () => {
    expect(greetingName(null)).toBe('');
    expect(greetingName(undefined)).toBe('');
  });

  it('keeps a one-word "The" as the name', () => {
    expect(greetingName('The')).toBe('The');
  });
});

describe('copyReminderButton', () => {
  it('is ready on every invoice while no reminder is being made', () => {
    expect(copyReminderButton(null, 7, 'INV-0007')).toEqual({
      copying: false, waiting: false, disabled: false,
      text: '📋 Copy reminder', label: 'Copy reminder for INV-0007', hint: null,
    });
  });

  it('says "Copying…" on the invoice whose reminder is being made', () => {
    expect(copyReminderButton(7, 7, 'INV-0007')).toEqual({
      copying: true, waiting: false, disabled: true,
      text: '📋 Copying…', label: 'Copying reminder for INV-0007', hint: null,
    });
  });

  it('makes every other invoice wait, with a visible hint instead of ignoring the tap', () => {
    const other = copyReminderButton(7, 8, 'INV-0008');
    expect(other).toEqual({
      copying: false, waiting: true, disabled: true,
      text: '📋 Copy reminder', label: 'Copy reminder for INV-0008', hint: 'Wait, copying another reminder',
    });
    // Ready again once the first one is done.
    expect(copyReminderButton(null, 8, 'INV-0008').disabled).toBe(false);
  });
});

describe('fetchInvoiceList', () => {
  const reply = (rows: unknown, ok = true) => new Response(JSON.stringify(rows), { status: ok ? 200 : 500 });

  it('asks the server for the filter and returns its rows', async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => { urls.push(url); return reply([{ id: 1 }]); }) as unknown as typeof fetch;
    expect(await fetchInvoiceList('overdue', new AbortController().signal, fake)).toEqual([{ id: 1 }]);
    expect(await fetchInvoiceList('all', new AbortController().signal, fake)).toEqual([{ id: 1 }]);
    expect(urls).toEqual(['/api/invoices?status=overdue', '/api/invoices']);
  });

  it('ignores a late reply for a filter the chef has left', async () => {
    // Two requests in flight: "all", then "overdue". "all" answers last.
    const pending: Array<(r: Response) => void> = [];
    const fake = (() => new Promise<Response>(resolve => pending.push(resolve))) as unknown as typeof fetch;
    const shown: unknown[] = [];
    const load = (filter: 'all' | 'overdue') => {
      const ctrl = new AbortController();
      const done = fetchInvoiceList(filter, ctrl.signal, fake).then(rows => { if (rows) shown.push(rows); });
      return { ctrl, done };
    };
    const first = load('all');
    first.ctrl.abort(); // the effect's cleanup when the filter changes
    const second = load('overdue');
    pending[1](reply([{ id: 2 }]));
    await second.done;
    pending[0](reply([{ id: 1 }, { id: 2 }, { id: 3 }]));
    await first.done;
    expect(shown).toEqual([[{ id: 2 }]]);
  });

  it('returns null when aborted before an error, and LIST_LOAD_FAILED for a failed request', async () => {
    const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await fetchInvoiceList('all', new AbortController().signal, failing)).toBe(LIST_LOAD_FAILED);
    expect(await fetchInvoiceList('overdue', new AbortController().signal, failing)).toBe(LIST_LOAD_FAILED);
    const gone = new AbortController();
    gone.abort();
    expect(await fetchInvoiceList('all', gone.signal, failing)).toBeNull();
    const broken = (async () => reply({ error: 'x' }, false)) as unknown as typeof fetch;
    expect(await fetchInvoiceList('all', new AbortController().signal, broken)).toBe(LIST_LOAD_FAILED);
    expect(await fetchInvoiceList('overdue', new AbortController().signal, broken)).toBe(LIST_LOAD_FAILED);
    // A 200 that isn't a list is a failure too, not "no invoices".
    const odd = (async () => reply({ rows: [] })) as unknown as typeof fetch;
    expect(await fetchInvoiceList('overdue', new AbortController().signal, odd)).toBe(LIST_LOAD_FAILED);
    const notJson = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    expect(await fetchInvoiceList('all', new AbortController().signal, notJson)).toBe(LIST_LOAD_FAILED);
  });

  it('returns LIST_SIGNED_OUT when the sign-in has ended (401), not a connection failure', async () => {
    const signedOut: typeof fetch = async () => new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401 });
    expect(await fetchInvoiceList('all', new AbortController().signal, signedOut)).toBe(LIST_SIGNED_OUT);
    expect(await fetchInvoiceList('overdue', new AbortController().signal, signedOut)).toBe(LIST_SIGNED_OUT);
    // Other refusals are still a failed load.
    const forbidden: typeof fetch = async () => new Response('{}', { status: 403 });
    expect(await fetchInvoiceList('all', new AbortController().signal, forbidden)).toBe(LIST_LOAD_FAILED);
    // A 401 for a filter the chef has left is ignored like any late reply.
    const gone = new AbortController();
    const late: typeof fetch = async () => { gone.abort(); return new Response('{}', { status: 401 }); };
    expect(await fetchInvoiceList('all', gone.signal, late)).toBeNull();
  });

  it('still returns an empty list when there really are none', async () => {
    const none = (async () => reply([])) as unknown as typeof fetch;
    expect(await fetchInvoiceList('overdue', new AbortController().signal, none)).toEqual([]);
  });
});

describe('invoiceListView', () => {
  const view = (over: Partial<Parameters<typeof invoiceListView>[0]>) =>
    invoiceListView({ loading: false, failure: null, count: 0, filter: 'all', ...over });

  it('says the load failed on the Overdue tab, never "No overdue invoices"', () => {
    expect(view({ failure: LIST_LOAD_FAILED, filter: 'overdue' })).toBe('failed');
  });

  it('says the load failed on the All tab, never "No invoices yet"', () => {
    expect(view({ failure: LIST_LOAD_FAILED, filter: 'all' })).toBe('failed');
  });

  it('says the load failed on every other tab too', () => {
    for (const filter of INVOICE_FILTERS) expect(view({ failure: LIST_LOAD_FAILED, filter })).toBe('failed');
  });

  it('says to sign in again when the sign-in has ended, on every tab', () => {
    for (const filter of INVOICE_FILTERS) expect(view({ failure: LIST_SIGNED_OUT, filter })).toBe('signed-out');
    expect(view({ loading: true, failure: LIST_SIGNED_OUT })).toBe('loading');
  });

  it('shows the empty states only after a load that worked', () => {
    expect(view({ filter: 'overdue' })).toBe('no-overdue');
    expect(view({ filter: 'all' })).toBe('no-invoices');
    expect(view({ filter: 'paid' })).toBe('no-invoices');
    expect(view({ filter: 'overdue', count: 2 })).toBe('list');
    expect(view({ loading: true, failure: LIST_LOAD_FAILED, filter: 'overdue' })).toBe('loading');
  });
});
