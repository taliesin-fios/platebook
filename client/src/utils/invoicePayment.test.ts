// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import {
  MAX_PAYMENT_NOTE_LEN, PAYMENT_METHODS, paidSummary, paymentBody, paymentErrorField, paymentFormError,
  paymentMethodLabel, paymentTimeZone, paymentToday, savedPaymentForm, type PaymentForm,
} from './invoicePayment';

const form = (over: Partial<PaymentForm> = {}): PaymentForm => ({
  paid_on: '2026-12-30', payment_method: 'check', payment_note: '', ...over,
});

describe('payment methods', () => {
  it('offers every method but Stripe, which only an online payment records', () => {
    expect(PAYMENT_METHODS.map(m => m.key)).toEqual(
      ['cash', 'check', 'card', 'bank_transfer', 'venmo', 'zelle', 'paypal', 'cash_app', 'other']);
    expect(paymentMethodLabel('cash_app')).toBe('Cash App');
    expect(paymentMethodLabel('stripe')).toBe('Online (Stripe)');
    expect(paymentMethodLabel(null)).toBe('');
    expect(paymentMethodLabel('bitcoin')).toBe('');
  });
});

describe('paymentFormError', () => {
  const today = '2027-01-02';
  it('accepts today and a past day', () => {
    expect(paymentFormError(form({ paid_on: today }), today)).toBeNull();
    expect(paymentFormError(form(), today, '2026-12-15')).toBeNull();
  });

  it('refuses a missing, future or too early date at the date field', () => {
    for (const paid_on of ['', 'yesterday', '2027-01-03', '1999-12-31']) {
      expect(paymentFormError(form({ paid_on }), today)?.field, paid_on).toBe('paid_on');
    }
    expect(paymentFormError(form({ paid_on: '2027-01-03' }), today)?.message).toBe("The paid date can't be in the future");
    // A deposit before the invoice is fine; more than a year before isn't.
    expect(paymentFormError(form({ paid_on: '2026-06-01' }), today, '2026-12-15')).toBeNull();
    expect(paymentFormError(form({ paid_on: '2025-12-01' }), today, '2026-12-15')?.field).toBe('paid_on');
  });

  it('refuses a note that is too long at the note field', () => {
    const long = 'x'.repeat(MAX_PAYMENT_NOTE_LEN + 1);
    expect(paymentFormError(form({ payment_note: long }), today)?.field).toBe('payment_note');
    expect(paymentFormError(form({ payment_note: 'x'.repeat(MAX_PAYMENT_NOTE_LEN) }), today)).toBeNull();
  });
});

describe('paymentBody and server errors', () => {
  it('sends no method as null and the note trimmed', () => {
    expect(paymentBody(form({ payment_method: '', payment_note: '  #1042 ' })))
      .toEqual({ paid_on: '2026-12-30', payment_method: null, payment_note: '#1042' });
  });

  it('maps the server codes to their fields', () => {
    expect(paymentErrorField('INVALID_PAID_ON')).toBe('paid_on');
    expect(paymentErrorField('INVALID_PAYMENT_METHOD')).toBe('payment_method');
    expect(paymentErrorField('INVALID_PAYMENT_NOTE')).toBe('payment_note');
    expect(paymentErrorField('STATUS_LOCKED')).toBeNull();
    expect(paymentErrorField(undefined)).toBeNull();
  });
});

describe('paidSummary', () => {
  it('gives the day on the account clock and the method', () => {
    // 20:00 UTC on Dec 31 is noon in Los Angeles; 22:00 UTC on Dec 31 is
    // Jan 1 at UTC+14.
    expect(paidSummary('2025-12-31 20:00:00', 'check', 'America/Los_Angeles')).toBe('Paid Dec 31 · Check');
    expect(paidSummary('2024-12-31 22:00:00', 'zelle', 'Pacific/Kiritimati', true)).toBe('Paid Jan 1, 2025 · Zelle');
    expect(paidSummary('2025-12-31 20:00:00', null, 'America/Los_Angeles')).toBe('Paid Dec 31');
    expect(paidSummary('2025-12-31 20:00:00', 'stripe', 'UTC')).toBe('Paid Dec 31 · Online (Stripe)');
    expect(paidSummary(null, 'cash', 'UTC')).toBe('');
  });

  it('opens the edit form on the saved payment', () => {
    expect(savedPaymentForm('2025-12-31 20:00:00', 'check', '#77', 'America/Los_Angeles', '2027-01-02'))
      .toEqual({ paid_on: '2025-12-31', payment_method: 'check', payment_note: '#77' });
    expect(savedPaymentForm(null, null, null, 'UTC', '2027-01-02'))
      .toEqual({ paid_on: '2027-01-02', payment_method: '', payment_note: '' });
  });
});

describe('with no account time zone', () => {
  // 11:30 PM on Dec 31 in UTC is already Jan 1 in a browser ahead of UTC,
  // but the server (UTC) still says Dec 31.
  const lateNight = new Date('2026-12-31T23:30:00Z');

  it("reads a payment's day in UTC, as the server does, not the browser's zone", () => {
    expect(paymentTimeZone(null)).toBe('UTC');
    expect(paymentTimeZone(undefined)).toBe('UTC');
    expect(paymentTimeZone('Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(paymentToday(null, lateNight)).toBe('2026-12-31');
    expect(paymentToday('Asia/Tokyo', lateNight)).toBe('2027-01-01');
    expect(paymentToday('America/Los_Angeles', lateNight)).toBe('2026-12-31');
  });

  it("so UTC's today is the default and is allowed", () => {
    const today = paymentToday(null, lateNight);
    expect(paymentFormError(form({ paid_on: today }), today)).toBeNull();
    expect(savedPaymentForm(null, null, null, null, today).paid_on).toBe('2026-12-31');
    // A saved payment's day and summary are UTC's too.
    expect(savedPaymentForm('2026-12-31 23:00:00', 'cash', null, null, today).paid_on).toBe('2026-12-31');
    expect(paidSummary('2026-12-31 23:00:00', 'cash', null)).toBe('Paid Dec 31 · Cash');
  });
});
