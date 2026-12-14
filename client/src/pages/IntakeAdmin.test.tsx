// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { ToastProvider } from '../components/Toast';
import type { Intake } from '../types';
import { IntakeDetail } from './IntakeAdmin';

/** A synthetic inquiry with every optional answer left blank. */
function blankIntake(overrides: Partial<Intake> = {}): Intake {
  return {
    id: 1, account_id: 1, name: 'Test Client', email: 'client@example.test', phone: null, address: null,
    household_type: null, adults: null, children: null, preferred_serving_size: null,
    allergens: [], dietary_styles: [], liked_proteins: [],
    disliked_foods: null, spice_tolerance: null, cuisine_preferences: null,
    preferred_day: null, preferred_time: null, scheduling_notes: null, kitchen_notes: null,
    client_containers: null, grocery_handling: null, number_of_meals: null, notes_for_chef: null,
    terms_accepted: 1, terms_accepted_at: null, status: 'submitted', payment_status: 'not_requested',
    payment_notes: null, stripe_session_id: null, stripe_payment_intent: null,
    booking_fee_amount: null, booking_fee_paid_at: null, pdf_path: null, internal_notes: null,
    source: null, converted_client_id: null, created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
    confirmation_emailed_at: null, confirmation_email_failed_at: null, chef_alert_failed_at: null, deleted_at: null,
    ...overrides,
  };
}

/** The chef's inquiry detail as first rendered (effects such as the payments fetch don't run). */
function renderDetail(intake: Intake): string {
  const noop = () => {};
  return renderToStaticMarkup(
    <MemoryRouter>
      <ToastProvider>
        <IntakeDetail intake={intake} onClose={noop} onStatusChange={noop} onConvert={noop}
          onEmailChange={noop} onRemoved={noop} />
      </ToastProvider>
    </MemoryRouter>,
  );
}

/** The value shown next to a label in the detail, or null when the row is hidden. */
function rowValue(html: string, label: string): string | null {
  const match = html.match(new RegExp(`<span class="text-gray-500">${label}</span><span[^>]*>([^<]*)</span>`));
  return match ? match[1] : null;
}

describe('IntakeDetail household', () => {
  it('hides the Household card when every household answer is blank', () => {
    const html = renderDetail(blankIntake());
    expect(html).not.toContain('Household');
    expect(rowValue(html, 'Children')).toBeNull();
  });

  it('shows Children: 0 when zero children is the only household answer', () => {
    const html = renderDetail(blankIntake({ children: 0 }));
    expect(html).toContain('Household');
    expect(rowValue(html, 'Children')).toBe('0');
    expect(rowValue(html, 'Adults')).toBeNull();
  });

  it('shows Children: 0 next to the adult count', () => {
    const html = renderDetail(blankIntake({ adults: 2, children: 0 }));
    expect(rowValue(html, 'Adults')).toBe('2');
    expect(rowValue(html, 'Children')).toBe('0');
  });

  it('still shows a non-zero child count and serving size', () => {
    const html = renderDetail(blankIntake({ adults: 2, children: 1, preferred_serving_size: 6 }));
    expect(rowValue(html, 'Children')).toBe('1');
    expect(rowValue(html, 'Serving Size')).toBe('6 servings');
  });
});
