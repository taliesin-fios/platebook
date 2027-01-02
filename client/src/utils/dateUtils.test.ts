// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, it, expect } from 'vitest';
import { parseLocalDate, fmtSessionDate, fmtUtcTimestamp, fmtTimeUntilUtc, parseUtcTimestamp, localTodayStr, localDateStrOffset, zonedDateStrOffset, zonedDateOfUtcTimestamp, fmtSessionTime, clientSessionLabel } from './dateUtils';

describe('parseLocalDate', () => {
  it('anchors a date-only string to local noon, not UTC midnight', () => {
    const d = parseLocalDate('2026-03-15');
    // Regardless of the runner's time zone, noon-local never rolls to the
    // previous or next calendar day the way UTC midnight can (C18).
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(2); // March = index 2
    expect(d.getDate()).toBe(15);
  });

  it('handles a full timestamp by taking only the date portion', () => {
    const d = parseLocalDate('2026-03-15T08:00:00.000Z');
    expect(d.getDate()).toBe(15);
  });

  it('returns an invalid date for empty/null input', () => {
    expect(Number.isNaN(parseLocalDate('').getTime())).toBe(true);
    expect(Number.isNaN(parseLocalDate(null).getTime())).toBe(true);
  });
});

describe('fmtSessionDate', () => {
  it('formats a date-only string correctly', () => {
    expect(fmtSessionDate('2026-01-01', 'yyyy-MM-dd')).toBe('2026-01-01');
  });

  it('never shifts to the previous day for dates near a US timezone boundary', () => {
    // This is the exact regression case: parseISO('2026-06-19') displayed as
    // June 18 in Pacific time because it parsed to UTC midnight.
    expect(fmtSessionDate('2026-06-19', 'MMMM d, yyyy')).toBe('June 19, 2026');
  });

  it('falls back to the raw string on invalid input', () => {
    expect(fmtSessionDate('not-a-date', 'yyyy-MM-dd')).toBe('not-a-date');
  });

  it('uses the fallback argument when provided', () => {
    expect(fmtSessionDate('', 'yyyy-MM-dd', 'N/A')).toBe('N/A');
  });
});

describe('fmtUtcTimestamp', () => {
  it('parses a SQLite datetime("now") string as UTC, not local time', () => {
    // '2026-01-01 00:00:00' with no 'Z' would be parsed as local time if we
    // didn't append it — that's exactly the bug this helper exists to avoid.
    // date-fns `format()` always renders in the runner's local time zone, so
    // instead of asserting a fixed clock string (which would only pass in
    // one timezone), assert the underlying instant is the UTC one by
    // building the expected instant with Date.UTC and comparing epoch ms.
    const formatted = fmtUtcTimestamp('2026-01-01 00:00:00', "yyyy-MM-dd'T'HH:mm:ss.SSS");
    const parsedBack = new Date(formatted); // reparsed as local time, same as it was formatted
    const expectedInstant = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parsedBack.getTime()).toBe(expectedInstant);
  });

  it('returns the fallback for empty input', () => {
    expect(fmtUtcTimestamp(null, 'yyyy-MM-dd', 'never')).toBe('never');
    expect(fmtUtcTimestamp('', 'yyyy-MM-dd', 'never')).toBe('never');
  });

  it('does not double-append Z if already present', () => {
    expect(() => fmtUtcTimestamp('2026-01-01T00:00:00Z', 'yyyy-MM-dd')).not.toThrow();
  });
});

describe('localTodayStr', () => {
  it('returns a YYYY-MM-DD string', () => {
    expect(localTodayStr()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('matches the local calendar date', () => {
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(localTodayStr()).toBe(expected);
  });
});

describe('localDateStrOffset', () => {
  it('adds local days across a month boundary', () => {
    expect(localDateStrOffset(6, new Date(2026, 9, 28, 12))).toBe('2026-11-03');
  });
  it('accepts negative offsets', () => {
    expect(localDateStrOffset(-1, new Date(2026, 0, 1, 12))).toBe('2025-12-31');
  });
});

describe('fmtTimeUntilUtc', () => {
  const now = new Date(Date.UTC(2026, 10, 5, 12, 0, 0));
  it('rounds to hours, then days', () => {
    expect(fmtTimeUntilUtc('2026-11-05 17:10:00', 'soon', now)).toBe('in about 5 hours');
    expect(fmtTimeUntilUtc('2026-11-05 13:00:00', 'soon', now)).toBe('in about 1 hour');
    expect(fmtTimeUntilUtc('2026-11-05 12:20:00', 'soon', now)).toBe('in under an hour');
    expect(fmtTimeUntilUtc('2026-11-09 12:00:00', 'soon', now)).toBe('in about 4 days');
  });
  it('falls back when missing or past', () => {
    expect(fmtTimeUntilUtc(null, 'soon', now)).toBe('soon');
    expect(fmtTimeUntilUtc('2026-11-05 11:00:00', 'soon', now)).toBe('soon');
    expect(fmtTimeUntilUtc('not a date', 'soon', now)).toBe('soon');
  });
});

describe('fmtSessionTime', () => {
  it('shows a 24-hour time on a 12-hour clock', () => {
    expect(fmtSessionTime('10:00')).toBe('10:00 AM');
    expect(fmtSessionTime('14:30')).toBe('2:30 PM');
    expect(fmtSessionTime('00:05')).toBe('12:05 AM');
    expect(fmtSessionTime('12:00')).toBe('12:00 PM');
    expect(fmtSessionTime('9:15:00')).toBe('9:15 AM');
  });

  it('leaves free-text and impossible times as typed', () => {
    expect(fmtSessionTime('after lunch')).toBe('after lunch');
    expect(fmtSessionTime('25:00')).toBe('25:00');
    expect(fmtSessionTime('10:75')).toBe('10:75');
  });

  it('shows the fallback for a missing time', () => {
    expect(fmtSessionTime(null)).toBe('—');
    expect(fmtSessionTime('  ')).toBe('—');
    expect(fmtSessionTime(undefined, '')).toBe('');
  });
});

describe('clientSessionLabel', () => {
  it('calls a past session "Last"', () => {
    expect(clientSessionLabel('2026-11-13', '2026-11-20')).toBe('Last: Nov 13, 2026');
  });

  it('says how far ahead a client is booked when the session is today or later', () => {
    expect(clientSessionLabel('2026-11-28', '2026-11-20')).toBe('Sessions through Nov 28, 2026');
    expect(clientSessionLabel('2026-11-20', '2026-11-20')).toBe('Sessions through Nov 20, 2026');
  });

  it('shows nothing without a date', () => {
    expect(clientSessionLabel(null, '2026-11-20')).toBe('');
    expect(clientSessionLabel('', '2026-11-20')).toBe('');
  });
});

describe('parseUtcTimestamp', () => {
  it('reads the server’s UTC timestamps as UTC', () => {
    expect(parseUtcTimestamp('2026-12-30 18:00:00')).toBe(Date.UTC(2026, 11, 30, 18));
    expect(parseUtcTimestamp('2026-12-30T18:00:00Z')).toBe(Date.UTC(2026, 11, 30, 18));
  });
  it('is null when missing or unreadable', () => {
    expect(parseUtcTimestamp(null)).toBeNull();
    expect(parseUtcTimestamp('')).toBeNull();
    expect(parseUtcTimestamp('soon')).toBeNull();
  });
});

describe('zonedDateOfUtcTimestamp', () => {
  it('is the day a UTC timestamp falls on in the account’s zone, not the UTC day', () => {
    // 3:30 am UTC on Dec 12 is still the evening of Dec 11 in Los Angeles.
    expect(zonedDateOfUtcTimestamp('2026-12-12 03:30:00', 'America/Los_Angeles')).toBe('2026-12-11');
    expect(zonedDateOfUtcTimestamp('2026-12-12 03:30:00', 'UTC')).toBe('2026-12-12');
    // 11 pm UTC on Dec 31 is already Jan 1 in Auckland.
    expect(zonedDateOfUtcTimestamp('2026-12-31 23:00:00', 'Pacific/Auckland')).toBe('2027-01-01');
  });

  it('with no zone, the local date; empty for a missing or unreadable timestamp', () => {
    const ts = '2026-06-01 12:00:00';
    expect(zonedDateOfUtcTimestamp(ts, null)).toBe(localDateStrOffset(0, new Date('2026-06-01T12:00:00Z')));
    expect(zonedDateOfUtcTimestamp(null, 'UTC')).toBe('');
    expect(zonedDateOfUtcTimestamp('not a date', 'UTC')).toBe('');
  });
});

describe('zonedDateStrOffset', () => {
  // 7:30 am UTC on Dec 31: still Dec 30 in Los Angeles, already Dec 31 in Auckland.
  const at = new Date(Date.UTC(2026, 11, 31, 7, 30));

  it('is the date on the account’s clock, then days after it (across months and years)', () => {
    expect(zonedDateStrOffset('America/Los_Angeles', 0, at)).toBe('2026-12-30');
    expect(zonedDateStrOffset('America/Los_Angeles', 1, at)).toBe('2026-12-31');
    expect(zonedDateStrOffset('Pacific/Auckland', 0, at)).toBe('2026-12-31');
    expect(zonedDateStrOffset('Pacific/Auckland', 1, at)).toBe('2027-01-01');
    expect(zonedDateStrOffset('UTC', -1, at)).toBe('2026-12-30');
  });

  it('with no zone, or one the browser does not know, the local date', () => {
    expect(zonedDateStrOffset(null, 1, at)).toBe(localDateStrOffset(1, at));
    expect(zonedDateStrOffset('', 0, at)).toBe(localDateStrOffset(0, at));
    expect(zonedDateStrOffset('Not/AZone', 0, at)).toBe(localDateStrOffset(0, at));
  });
});
