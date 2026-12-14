// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The "Delete client" confirmation. Removing a client keeps their sessions,
 * so one booked for today or later stays on the calendar: say so, so the chef
 * can cancel it first instead of finding it there later.
 */
export function deleteClientMessage(
  client: { name: string; last_session_date: string | null } | null,
  today: string,
): string {
  if (!client) return '';
  const base = `Remove ${client.name} from your client list? Their past sessions and invoices are kept.`;
  const upcoming = !!client.last_session_date && client.last_session_date >= today;
  return upcoming
    ? `${base} They still have a session booked for ${client.last_session_date === today ? 'today' : 'a later date'}: it stays on your calendar, so cancel it first if it isn't happening.`
    : base;
}
