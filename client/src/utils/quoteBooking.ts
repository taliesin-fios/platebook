// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { Id, QuoteDetail, QuoteStatus, SessionListItem } from '../types';

/**
 * Booking a session from an accepted quote: the quote builder links to the
 * new-session wizard with the quote's client, date, guests and dishes in the
 * address, and the wizard reads them back here. Nothing in the address is
 * trusted: ids the account doesn't own are dropped once its clients and
 * recipes load, and the server checks ownership and allergens on create.
 */

/** Most dishes the wizard takes from the address (a quote can name more; none realistically does). */
export const MAX_PREFILL_RECIPES = 100;

/** Quote statuses that offer "Book a session". */
export const canBookFromQuote = (status: QuoteStatus): boolean => status === 'accepted';

/** The quote's dishes in menu order (course by course), each once. */
export function quoteRecipeIds(q: Pick<QuoteDetail, 'inputs'>): number[] {
  const seen = new Set<number>();
  for (const course of q.inputs.courses) {
    for (const id of course.recipe_ids) seen.add(id);
  }
  return [...seen];
}

/** `/sessions/new?…` prefilled from a saved quote. */
export function bookSessionPath(q: Pick<QuoteDetail, 'id' | 'client_id' | 'event_date' | 'inputs'>): string {
  const params = new URLSearchParams();
  if (q.client_id) params.set('client_id', String(q.client_id));
  if (q.event_date) params.set('date', q.event_date);
  if (q.inputs.guests > 0) params.set('servings', String(q.inputs.guests));
  const recipes = quoteRecipeIds(q).slice(0, MAX_PREFILL_RECIPES);
  if (recipes.length) params.set('recipes', recipes.join(','));
  params.set('quote', String(q.id));
  // Commas are safe in a query string; keep the list readable.
  return `/sessions/new?${params.toString().replace(/%2C/g, ',')}`;
}

/**
 * The client's sessions already on `date`, cancelled ones left out: booking
 * from the quote again would double-book them.
 */
export function sessionsOnDate(
  sessions: Pick<SessionListItem, 'id' | 'client_id' | 'session_date' | 'status'>[] | null | undefined,
  clientId: Id | null,
  date: string,
): number[] {
  if (!sessions || !clientId || !date) return [];
  return sessions
    .filter(s => s.client_id === clientId && s.session_date === date && s.status !== 'Cancelled')
    .map(s => s.id);
}

/** The button's words: "another" once the client has a session that day. */
export const bookButtonLabel = (existing: number): string =>
  existing > 0 ? 'Book another session' : 'Book a session';

/** A positive whole-number id as written in the address ("12"), else null. */
export function parseId(raw: string | null | undefined): number | null {
  if (!raw || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** A real calendar date written YYYY-MM-DD, else ''. */
export function parseDateParam(raw: string | null | undefined): string {
  const m = raw ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw) : null;
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d ? raw! : '';
}

/** What the new-session wizard takes from its address. */
export interface SessionPrefill {
  /** A client id ('' when absent or unreadable). */
  clientId: string;
  /** YYYY-MM-DD ('' when absent or not a real date). */
  date: string;
  /** Guests from a quote, unclamped (null when absent or unreadable). */
  servings: number | null;
  /** Dish ids, each once, in order; junk entries are skipped. */
  recipeIds: number[];
  /** The quote this booking comes from (null when none). */
  quoteId: number | null;
}

export function parseSessionPrefill(params: URLSearchParams): SessionPrefill {
  const clientId = parseId(params.get('client_id'));
  const recipeIds: number[] = [];
  for (const part of (params.get('recipes') ?? '').split(',')) {
    const id = parseId(part.trim());
    if (id !== null && !recipeIds.includes(id)) recipeIds.push(id);
    if (recipeIds.length >= MAX_PREFILL_RECIPES) break;
  }
  return {
    clientId: clientId === null ? '' : String(clientId),
    date: parseDateParam(params.get('date')),
    servings: parseId(params.get('servings')),
    recipeIds,
    quoteId: parseId(params.get('quote')),
  };
}

/**
 * The prefilled dishes the account can book: ids among its (active) recipes,
 * in the address's order. `dropped` counts the rest, such as a dish removed
 * since the quote was written.
 */
export function ownedRecipeIds(ids: number[], recipes: { id: Id }[]): { kept: number[]; dropped: number } {
  const owned = new Set(recipes.map(r => r.id));
  const kept = ids.filter(id => owned.has(id));
  return { kept, dropped: ids.length - kept.length };
}

/** Longest event name a quote takes (the server's limit, in characters). */
const MAX_EVENT_NAME = 200;

/** What a copy is made from: the quote as the form shows it (`toBody`). */
type QuoteCopySource = Pick<QuoteDetail, 'client_id' | 'event_name' | 'event_date' | 'message' | 'inputs'>;

/**
 * POST /api/quotes body for a copy of `q`: the same client, date, menu and
 * prices as a new draft, with no invoice. Nothing is sent to the client.
 * The name is cut by characters (code points), as the server counts them,
 * so an emoji at the cut isn't split in half.
 */
export function duplicateQuoteBody(q: QuoteCopySource) {
  const name = q.event_name.trim();
  const suffix = ' (copy)';
  return {
    client_id: q.client_id,
    status: 'draft' as QuoteStatus,
    event_name: name ? `${Array.from(name).slice(0, MAX_EVENT_NAME - suffix.length).join('')}${suffix}` : '',
    event_date: q.event_date,
    message: q.message,
    inputs: q.inputs,
  };
}

/**
 * "Duplicate as a new draft": one POST of the quote as the form shows it,
 * unsaved changes included. The original is never saved on the way, so an
 * Accepted quote the client agreed to can't change behind the chef's back.
 */
export function duplicateQuote(
  form: QuoteCopySource,
  call: (url: string, method: 'POST', body: unknown) => Promise<QuoteDetail>,
): Promise<QuoteDetail> {
  return call('/api/quotes', 'POST', duplicateQuoteBody(form));
}

/**
 * What an allergen acknowledgement on the Review step covers: each chosen
 * dish that conflicts with the client's allergens, with those allergens.
 * '' when nothing conflicts. Any change (another dish, one dropped, a client
 * with other allergens) gives another key, so the chef is asked again.
 */
export function allergenAcknowledgementKey(dishes: { id: Id; conflicts: string[] }[]): string {
  return dishes
    .filter(d => d.conflicts.length > 0)
    .map(d => `${d.id}:${[...d.conflicts].map(a => a.toLowerCase()).sort().join('|')}`)
    .sort()
    .join(',');
}
