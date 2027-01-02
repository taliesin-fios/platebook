// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import PageHeader from '../components/PageHeader';
import ConfirmModal from '../components/ConfirmModal';
import { useToast } from '../components/Toast';
import { Choice, Label, Money, Section, Unit } from '../components/CakeCalculatorForm';
import { useAppSettings } from '../App';
import { APP_NAME } from '../constants';
import { apiCall, errorMessage, useApi } from '../hooks/useApi';
import { fmtCents } from '../utils/money';
import { downloadServerPdf } from '../utils/serverPdf';
import { type RoundTo, ROUND_TO_OPTIONS, isBadAmount, isBadMargin, isBadPct, marginToMarkup, readNumber, resolveDefaults } from '../utils/cakePricing';
import {
  type QuoteFieldError,
  type QuoteFormState,
  MAX_COURSES,
  MAX_EXTRAS,
  MAX_QUOTE_TAX_PCT,
  MAX_RECIPES_PER_COURSE,
  MAX_SERVICE_FEE_PCT,
  QUOTE_ERROR_TEXT,
  QUOTE_STATUS_LABEL,
  STARTING_QUOTE,
  fromDetail,
  newRowKey,
  quoteErrors,
  quoteFilename,
  quoteText,
  toBody,
  toInputs,
} from '../utils/eventQuote';
import { bookButtonLabel, bookSessionPath, canBookFromQuote, duplicateQuote, sessionsOnDate } from '../utils/quoteBooking';
import type {
  ClientListItem, QuoteDetail, QuoteInvoiceResponse, QuotePricing, QuoteStatus, QuoteWarning, Recipe, SessionListItem,
} from '../types';

const WARNING_TEXT: Record<QuoteWarning, string> = {
  no_labour: 'Add your hours and hourly rate. Without them, this price doesn\u2019t pay you for your time.',
  no_food_cost: 'No food cost yet. Add what each course costs you per guest.',
  below_cost: 'Your price per guest is below what the food and your time cost.',
};

const ROUND_LABEL: Record<RoundTo, string> = { 0: 'To the cent', 1: 'Next $1', 5: 'Next $5', 10: 'Next $10' };
const STATUSES: QuoteStatus[] = ['draft', 'sent', 'accepted', 'declined'];

type Busy = 'save' | 'pdf' | 'invoice' | 'copy' | 'book' | 'duplicate' | null;

/**
 * Event quotes: price a dinner party or event (courses, labour, extras,
 * service fee, tax, deposit), save it, download the client's PDF and make
 * an invoice draft from it. The server prices every change
 * (POST /api/quotes/price), so what the page shows is what the PDF and the
 * invoice will say.
 */
export default function QuoteBuilder() {
  const params = useParams();
  // `/quotes/new` is a new quote; `/quotes/:id` a saved one.
  const id = params.id && params.id !== 'new' ? params.id : undefined;
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { show } = useToast();
  const appSettings = useAppSettings();

  const [state, setState] = useState<QuoteFormState>(() => ({
    ...STARTING_QUOTE,
    clientId: searchParams.get('client_id') ?? '',
  }));
  const [saved, setSaved] = useState<QuoteDetail | null>(null);
  const [savedBody, setSavedBody] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pricing, setPricing] = useState<QuotePricing | null>(null);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { data: clients } = useApi<ClientListItem[]>('/api/clients');
  const { data: recipes } = useApi<Recipe[]>('/api/recipes');
  // An accepted quote books a session; the client's sessions show whether
  // one is already on the event's date.
  const bookClientId = canBookFromQuote(state.status) && state.clientId ? Number(state.clientId) : null;
  const { data: clientSessions } = useApi<SessionListItem[]>(
    bookClientId ? `/api/sessions?client_id=${bookClientId}` : null,
  );
  const booked = sessionsOnDate(clientSessions, bookClientId, state.eventDate);

  const onChange = (patch: Partial<QuoteFormState>) => setState(s => ({ ...s, ...patch }));

  // A saved quote: load it (unless it's the one just saved here).
  useEffect(() => {
    if (!id) {
      // Back to /quotes/new from a saved quote: start over.
      if (saved) {
        setState({ ...STARTING_QUOTE, clientId: searchParams.get('client_id') ?? '' });
        setSaved(null);
        setSavedBody(null);
        setPricing(null);
      }
      return;
    }
    if (saved?.id === Number(id)) return;
    let live = true;
    setLoading(true);
    apiCall<QuoteDetail>(`/api/quotes/${id}`)
      .then(q => {
        if (!live) return;
        const form = fromDetail(q);
        setState(form);
        setSaved(q);
        setSavedBody(JSON.stringify(toBody(form)));
        setPricing(q.pricing);
      })
      .catch(err => live && setLoadError(errorMessage(err) || 'Could not load the quote'))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // A new quote starts from the hourly rate saved with the cake calculator.
  const settingsLoaded = appSettings.account_id !== undefined;
  useEffect(() => {
    if (id || !settingsLoaded) return;
    const rate = resolveDefaults(appSettings.cake_pricing).hourly_rate;
    setState(s => (s.hourlyRate === '' && rate > 0 ? { ...s, hourlyRate: String(rate) } : s));
  }, [id, settingsLoaded, appSettings.cake_pricing]);

  // Live pricing from the server, a moment after typing stops.
  const errors = useMemo(() => quoteErrors(state), [state]);
  const inputsKey = useMemo(() => {
    const inputs = toInputs(state);
    return inputs ? JSON.stringify(inputs) : null;
  }, [state]);
  const seq = useRef(0);
  useEffect(() => {
    const n = ++seq.current;
    if (!inputsKey) return;
    const timer = setTimeout(() => {
      apiCall<QuotePricing>('/api/quotes/price', 'POST', { inputs: JSON.parse(inputsKey) })
        .then(p => { if (n === seq.current) { setPricing(p); setPriceError(null); } })
        .catch(err => { if (n === seq.current) { setPricing(null); setPriceError(errorMessage(err)); } });
    }, 250);
    return () => clearTimeout(timer);
  }, [inputsKey]);
  const shown = inputsKey ? pricing : null;

  const recipeName = useMemo(() => {
    const names = new Map<number, string>();
    saved?.recipes.forEach(r => names.set(r.id, r.name));
    recipes?.forEach(r => names.set(r.id, r.name));
    return names;
  }, [recipes, saved]);

  const body = useMemo(() => toBody(state), [state]);
  const dirty = !saved || JSON.stringify(body) !== savedBody;
  const bad = (e: QuoteFieldError) => errors.includes(e);

  const save = async (): Promise<QuoteDetail | null> => {
    if (!body) {
      show('Fix the fields marked in red first', 'error');
      return null;
    }
    const q = saved
      ? await apiCall<QuoteDetail>(`/api/quotes/${saved.id}`, 'PUT', body)
      : await apiCall<QuoteDetail>('/api/quotes', 'POST', body);
    setSaved(q);
    setSavedBody(JSON.stringify(body));
    setPricing(q.pricing);
    if (!saved) navigate(`/quotes/${q.id}`, { replace: true });
    return q;
  };

  /** Runs `action` with the quote saved first (when it has changes). */
  const withSaved = (kind: Exclude<Busy, null>, action: (q: QuoteDetail) => Promise<void>, failure: string) => async () => {
    setBusy(kind);
    try {
      const q = saved && !dirty ? saved : await save();
      if (q) await action(q);
    } catch (err) {
      show(errorMessage(err) || failure, 'error');
    } finally {
      setBusy(null);
    }
  };

  const onSave = withSaved('save', async () => { show('Quote saved', 'success'); }, 'Could not save the quote');
  const onPdf = withSaved('pdf', q => downloadServerPdf(`/api/quotes/${q.id}/pdf`, quoteFilename(q)), 'Could not make the PDF');
  const onCopy = withSaved('copy', async q => {
    await navigator.clipboard.writeText(quoteText(q, appSettings.business_name));
    show('Quote copied: paste it into a message or email', 'success');
  }, 'Could not copy the quote');
  const onInvoice = withSaved('invoice', async q => {
    const r = await apiCall<QuoteInvoiceResponse>(`/api/quotes/${q.id}/invoice`, 'POST', {});
    show(r.created ? 'Invoice draft made from the quote' : 'This quote already has an invoice draft', 'success');
    navigate(`/invoices/${r.invoice.id}`);
  }, 'Could not make the invoice draft');

  const onBook = withSaved('book', async q => { navigate(bookSessionPath(q)); }, 'Could not start the booking');
  // The copy is made from what the form shows, unsaved changes included, and
  // the original is left exactly as saved: duplicating never saves it, so an
  // Accepted quote the client agreed to can't change on the way.
  const onDuplicate = async () => {
    if (!saved) return;
    if (!body) {
      show('Fix the fields marked in red first', 'error');
      return;
    }
    const withChanges = dirty;
    setBusy('duplicate');
    try {
      const copy = await duplicateQuote(body, apiCall);
      show(withChanges ? 'Copied as a new draft with your changes. The original quote is unchanged.' : 'Copied as a new draft', 'success');
      navigate(`/quotes/${copy.id}`);
    } catch (err) {
      show(errorMessage(err) || 'Could not copy the quote', 'error');
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!saved) return;
    try {
      await apiCall(`/api/quotes/${saved.id}`, 'DELETE');
      show('Quote deleted', 'success');
      navigate('/quotes');
    } catch (err) {
      show(errorMessage(err) || 'Could not delete the quote', 'error');
      setConfirmDelete(false);
    }
  };

  if (loading) {
    return (
      <div className="page">
        <PageHeader title="Event quote" back="/quotes" />
        <div className="px-4 pt-8 text-center text-gray-500">Loading…</div>
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="page">
        <PageHeader title="Event quote" back="/quotes" />
        <div className="px-4 pt-8 text-center text-gray-500">{loadError}</div>
      </div>
    );
  }

  const s = state;
  const updateCourse = (i: number, patch: Partial<QuoteFormState['courses'][number]>) =>
    onChange({ courses: s.courses.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const updateExtra = (i: number, patch: Partial<QuoteFormState['extras'][number]>) =>
    onChange({ extras: s.extras.map((e, j) => (j === i ? { ...e, ...patch } : e)) });
  const markup = isBadMargin(s.marginPct) ? null : marginToMarkup(readNumber(s.marginPct));
  const liveInvoice = saved?.invoice && !saved.invoice.replaceable ? saved.invoice : null;
  const canAct = busy === null && body !== null;

  return (
    <div className="page md:overflow-visible!">
      <PageHeader
        title={saved ? (saved.event_name || 'Event quote') : 'New event quote'}
        back="/quotes"
        subtitle="Price a dinner party or event, then print it or make the invoice"
      />

      <div className="px-4 pt-4 pb-28 md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-4 md:items-start">
        <aside className="card mb-4 md:mb-0 md:order-2 md:sticky md:top-20" aria-label="Quote total">
          <div>
            {/* Read out as prices change: the price per guest and the total only. */}
            <div aria-live="polite" aria-atomic="true">
              <div className="text-xs uppercase tracking-wide text-gray-500">Price per guest</div>
              <div className="text-3xl font-bold text-navy" data-testid="quote-per-guest">
                {shown ? fmtCents(shown.per_guest_cents) : '—'}
              </div>
              {shown && (
                <div className="text-sm text-gray-600 mt-1">
                  Total <span className="font-semibold text-navy" data-testid="quote-total">{fmtCents(shown.total_cents)}</span>
                  {' '}for {shown.guests} {shown.guests === 1 ? 'guest' : 'guests'}
                </div>
              )}
            </div>
            {shown ? (
              <div className="text-sm text-gray-600 mt-0.5 space-y-0.5">
                <div>{fmtCents(shown.total_per_guest_cents)} a guest with fees and tax</div>
                {shown.deposit_cents > 0 && (
                  <div>
                    <span data-testid="quote-deposit">{fmtCents(shown.deposit_cents)}</span> deposit to book
                    {' '}· {fmtCents(shown.balance_cents)} after
                  </div>
                )}
                <div>Break-even: {fmtCents(shown.cost_per_guest_cents)} a guest</div>
                <div>
                  Profit {fmtCents(shown.profit_cents)} · {shown.margin_pct}% margin
                  {shown.markup_pct !== null && ` (${shown.markup_pct}% markup)`}
                </div>
                {shown.effective_hourly_cents !== null && (
                  <div>You earn about {fmtCents(shown.effective_hourly_cents)} an hour</div>
                )}
              </div>
            ) : errors.length > 0 ? (
              <p className="text-sm text-gray-600 mt-1">Fix this to see a price:</p>
            ) : priceError ? (
              <p className="text-sm text-danger mt-1" role="alert">{priceError}</p>
            ) : (
              <p className="text-sm text-gray-600 mt-1">Working it out…</p>
            )}
          </div>
          {errors.length > 0 && (
            <ul className="mt-3 space-y-1">
              {errors.map(e => (
                <li key={e} className="text-xs text-danger bg-ivory border border-gray-200 rounded-lg px-2.5 py-1.5">{QUOTE_ERROR_TEXT[e]}</li>
              ))}
            </ul>
          )}
          {shown && shown.warnings.length > 0 && (
            <ul className="mt-3 space-y-1">
              {shown.warnings.map(w => (
                <li key={w} className="text-xs text-terracotta bg-ivory border border-gray-200 rounded-lg px-2.5 py-1.5">{WARNING_TEXT[w]}</li>
              ))}
            </ul>
          )}
          {shown && (
            <dl className="mt-4 text-sm space-y-1 border-t border-gray-100 pt-3">
              {([
                ['Food', shown.food_cents],
                ['Your time', shown.labour_cents],
                ['Menu price', shown.menu_cents],
                ['Service fee', shown.service_fee_cents],
                ['Extras', shown.extras_cents],
                ['Travel', shown.travel_cents],
                ['Tax', shown.tax_cents],
              ] as const).filter(([, c], i) => c > 0 || i === 2).map(([label, c]) => (
                <div key={label} className="flex justify-between gap-2">
                  <dt className="text-gray-500">{label}</dt>
                  <dd className="font-medium text-navy">{fmtCents(c)}</dd>
                </div>
              ))}
            </dl>
          )}
          <p className="text-xs text-gray-500 mt-3">
            Your costs and profit stay here: the client&apos;s PDF shows the menu, prices, total and deposit.
          </p>
          <div className="mt-4 flex flex-col gap-2">
            <button type="button" className="w-full py-3 bg-navy text-white rounded-xl font-semibold disabled:opacity-60"
              disabled={!canAct || !dirty} onClick={onSave}>
              {busy === 'save' ? 'Saving…' : saved && !dirty ? 'Saved' : 'Save quote'}
            </button>
            <button type="button" className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
              disabled={!canAct} onClick={onPdf}>
              {busy === 'pdf' ? 'Making the PDF…' : 'Download PDF to print or send'}
            </button>
            <button type="button" className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
              disabled={!canAct} onClick={onCopy}>
              {busy === 'copy' ? 'Copying…' : 'Copy as text'}
            </button>
            {liveInvoice && !dirty ? (
              <button type="button" className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm"
                onClick={() => navigate(`/invoices/${liveInvoice.id}`)}>
                Open invoice {liveInvoice.invoice_number || `#${liveInvoice.id}`}
              </button>
            ) : (
              <button type="button" className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
                disabled={!canAct || !shown || shown.per_guest_cents <= 0} onClick={onInvoice}>
                {busy === 'invoice' ? 'Making it…' : 'Make invoice draft'}
              </button>
            )}
            {liveInvoice && dirty && (
              <p className="text-xs text-gray-500">
                Invoice {liveInvoice.invoice_number || `#${liveInvoice.id}`} was made from this quote. Changes here don&apos;t change it.
              </p>
            )}
            {canBookFromQuote(s.status) && (
              <button type="button" className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
                disabled={!canAct} onClick={onBook}>
                {busy === 'book' ? 'Opening…' : bookButtonLabel(booked.length)}
              </button>
            )}
            {canBookFromQuote(s.status) && booked.length > 0 && (
              <p className="text-xs text-gray-500" data-testid="quote-booked">
                This client already has a session on this date.{' '}
                <Link to={`/sessions/${booked[0]}`} className="font-semibold text-green-dark underline">Open it</Link>
              </p>
            )}
            {saved && (
              <button type="button" className="text-sm text-navy font-medium min-h-[44px] disabled:opacity-60"
                disabled={!canAct} onClick={onDuplicate}>
                {busy === 'duplicate' ? 'Copying…' : 'Duplicate as a new draft'}
              </button>
            )}
            {saved && (
              <button type="button" className="text-sm text-danger font-medium min-h-[44px]"
                onClick={() => setConfirmDelete(true)}>
                Delete quote
              </button>
            )}
          </div>
        </aside>

        <div className="space-y-4 md:order-1">
          <Section title="The event">
            <div className="space-y-3">
              <div>
                <Label htmlFor="quote-client">Client</Label>
                <select id="quote-client" className="input-field" value={s.clientId}
                  onChange={e => onChange({ clientId: e.target.value })}>
                  <option value="">No client yet</option>
                  {saved?.client_id && saved.client_name && !clients?.some(c => c.id === saved.client_id) && (
                    <option value={String(saved.client_id)}>{saved.client_name}</option>
                  )}
                  {clients?.map(c => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <Label htmlFor="quote-name">Event</Label>
                <input id="quote-name" className="input-field" value={s.eventName} maxLength={200}
                  placeholder="Anniversary dinner" onChange={e => onChange({ eventName: e.target.value })} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="quote-date">Date</Label>
                  <input id="quote-date" type="date" className="input-field" value={s.eventDate}
                    onChange={e => onChange({ eventDate: e.target.value })} />
                </div>
                <div>
                  <Label htmlFor="quote-guests">Guests</Label>
                  <input id="quote-guests" inputMode="numeric" placeholder="12"
                    className={`input-field${bad('guests') ? ' border-danger' : ''}`}
                    aria-invalid={bad('guests') || undefined}
                    aria-describedby={bad('guests') ? 'quote-guests-error' : undefined}
                    value={s.guests} onChange={e => onChange({ guests: e.target.value })} />
                  {bad('guests') && s.guests.trim() !== '' && (
                    <p id="quote-guests-error" className="text-xs text-danger mt-1">A whole number, 1 or more</p>
                  )}
                </div>
              </div>
              <div>
                <Label htmlFor="quote-status">Status</Label>
                <select id="quote-status" className="input-field" value={s.status}
                  onChange={e => onChange({ status: e.target.value as QuoteStatus })}>
                  {STATUSES.map(st => <option key={st} value={st}>{QUOTE_STATUS_LABEL[st]}</option>)}
                </select>
                <p className="text-xs text-gray-500 mt-1">{APP_NAME} doesn&apos;t send quotes: mark it sent once you have.</p>
              </div>
            </div>
          </Section>

          <Section title="Menu" hint="What each course's food costs you per guest. Add dishes from your recipes to name them on the quote.">
            <div className="space-y-4">
              {s.courses.map((c, i) => {
                const label = c.name || `Course ${i + 1}`;
                const available = (recipes ?? []).filter(r => !c.recipeIds.includes(r.id));
                return (
                  <div key={c.rowKey} className="rounded-xl border border-gray-100 p-3 space-y-2">
                    <div className="flex items-center gap-2">
                      <input aria-label={`Course ${i + 1} name`} className="input-field flex-1 min-w-0" value={c.name}
                        placeholder={`Course ${i + 1}`} maxLength={200}
                        onChange={e => updateCourse(i, { name: e.target.value })} />
                      <button type="button" aria-label={`Remove ${label}`} className="text-gray-400 hover:text-danger px-1"
                        style={{ minHeight: 'auto' }}
                        onClick={() => onChange({ courses: s.courses.filter((_, j) => j !== i) })}>
                        ×
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <label htmlFor={`quote-course-${i}-cost`} className="text-sm text-gray-700 flex-1">Food cost per guest</label>
                      <div className="w-32 shrink-0">
                        <Money id={`quote-course-${i}-cost`} label={`${label} food cost per guest`} value={c.foodCost}
                          onChange={v => updateCourse(i, { foodCost: v })} />
                      </div>
                    </div>
                    {c.recipeIds.length > 0 && (
                      <ul className="flex flex-wrap gap-1.5" aria-label={`${label} dishes`}>
                        {c.recipeIds.map(rid => {
                          const name = recipeName.get(rid) ?? 'Recipe';
                          return (
                            <li key={rid} className="flex items-center gap-1 bg-green-light text-green-dark text-xs font-medium rounded-full pl-2.5 pr-1 py-0.5">
                              {name}
                              <button type="button" aria-label={`Remove ${name} from ${label}`} className="px-1"
                                style={{ minHeight: 'auto' }}
                                onClick={() => updateCourse(i, { recipeIds: c.recipeIds.filter(x => x !== rid) })}>
                                ×
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {available.length > 0 && c.recipeIds.length < MAX_RECIPES_PER_COURSE && (
                      <select aria-label={`Add a dish to ${label}`} className="input-field text-sm" value=""
                        onChange={e => e.target.value && updateCourse(i, { recipeIds: [...c.recipeIds, Number(e.target.value)] })}>
                        <option value="">+ Add a dish from your recipes</option>
                        {available.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                      </select>
                    )}
                  </div>
                );
              })}
              {s.courses.length < MAX_COURSES && (
                <button type="button" className="text-sm font-medium text-green-dark" style={{ minHeight: 'auto' }}
                  onClick={() => onChange({ courses: [...s.courses, { rowKey: newRowKey(), name: '', recipeIds: [], foodCost: '' }] })}>
                  + Add a course
                </button>
              )}
            </div>
          </Section>

          <Section title="Your time" hint="Planning, shopping, cooking, serving and cleanup. Paying yourself is a cost: the margin goes on top.">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="quote-hours">Hours</Label>
                <Unit id="quote-hours" unit="h" value={s.labourHours} placeholder="6" onChange={v => onChange({ labourHours: v })} />
              </div>
              <div>
                <Label htmlFor="quote-rate">Hourly rate</Label>
                <Money id="quote-rate" value={s.hourlyRate} placeholder="45" onChange={v => onChange({ hourlyRate: v })} />
              </div>
            </div>
          </Section>

          <Section title="Extras and travel" hint="Rentals, extra staff, a venue fee: charged at what they cost you, with no margin.">
            <div className="space-y-2">
              {s.extras.map((e, i) => {
                const label = e.description || `Extra ${i + 1}`;
                return (
                  <div key={e.rowKey} className="flex items-center gap-2">
                    <input aria-label={`Extra ${i + 1} description`} className="input-field flex-1 min-w-0" value={e.description}
                      placeholder="Rentals" maxLength={200} onChange={ev => updateExtra(i, { description: ev.target.value })} />
                    <div className="w-28 shrink-0">
                      <Money id={`quote-extra-${i}`} label={`${label} amount`} value={e.amount}
                        onChange={v => updateExtra(i, { amount: v })} />
                    </div>
                    <button type="button" aria-label={`Remove ${label}`} className="text-gray-400 hover:text-danger px-1"
                      style={{ minHeight: 'auto' }}
                      onClick={() => onChange({ extras: s.extras.filter((_, j) => j !== i) })}>
                      ×
                    </button>
                  </div>
                );
              })}
              {s.extras.length < MAX_EXTRAS && (
                <button type="button" className="text-sm font-medium text-green-dark" style={{ minHeight: 'auto' }}
                  onClick={() => onChange({ extras: [...s.extras, { rowKey: newRowKey(), description: '', amount: '' }] })}>
                  + Add an extra
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 mt-4">
              <div>
                <Label htmlFor="quote-miles">Travel miles</Label>
                <Unit id="quote-miles" unit="mi" value={s.travelMiles} placeholder="0" onChange={v => onChange({ travelMiles: v })} />
              </div>
              <div>
                <Label htmlFor="quote-mile-rate">Charge a mile</Label>
                <Money id="quote-mile-rate" value={s.travelRate} placeholder="0.70" onChange={v => onChange({ travelRate: v })} />
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-1">Count both ways if you charge for the drive back.</p>
          </Section>

          <Section title="Price" hint="The margin is your profit as a share of the menu price, after paying for the food and your time.">
            <div className="space-y-3">
              <div>
                <Label htmlFor="quote-margin">Profit margin</Label>
                <Unit id="quote-margin" unit="%" value={s.marginPct} placeholder="30"
                  bad={s.pricePerGuest.trim() === '' && isBadMargin(s.marginPct)} onChange={v => onChange({ marginPct: v })} />
                {markup !== null && <p className="text-xs text-gray-500 mt-1">A {readNumber(s.marginPct)}% margin is a {markup}% markup on cost.</p>}
              </div>
              <div>
                <span className="block text-sm font-medium text-gray-700 mb-1.5" id="quote-round-label">Round the price per guest up</span>
                <div role="group" aria-labelledby="quote-round-label">
                  <Choice<string> value={String(s.roundTo)}
                    options={ROUND_TO_OPTIONS.map(r => [String(r), ROUND_LABEL[r]] as [string, string])}
                    onChange={v => onChange({ roundTo: Number(v) as RoundTo })} />
                </div>
              </div>
              <div>
                <Label htmlFor="quote-own-price">Or set your own price per guest</Label>
                <Money id="quote-own-price" value={s.pricePerGuest} placeholder="Use the margin"
                  onChange={v => onChange({ pricePerGuest: v })} />
                {shown?.custom_price && (
                  <p className="text-xs text-gray-500 mt-1">The margin would ask {fmtCents(shown.suggested_per_guest_cents)} a guest.</p>
                )}
              </div>
            </div>
          </Section>

          <Section title="Fees, tax and deposit">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="quote-service">Service fee / gratuity</Label>
                <Unit id="quote-service" unit="%" value={s.serviceFeePct} placeholder="0"
                  bad={isBadPct(s.serviceFeePct, MAX_SERVICE_FEE_PCT)} onChange={v => onChange({ serviceFeePct: v })} />
              </div>
              <div>
                <Label htmlFor="quote-tax">Sales tax</Label>
                <Unit id="quote-tax" unit="%" value={s.taxPct} placeholder="0"
                  bad={isBadPct(s.taxPct, MAX_QUOTE_TAX_PCT)} onChange={v => onChange({ taxPct: v })} />
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-1">The service fee is on the menu price; tax is on everything, as on the invoice.</p>
            <div className="mt-4">
              <span className="block text-sm font-medium text-gray-700 mb-1.5" id="quote-deposit-label">Deposit to book</span>
              <div role="group" aria-labelledby="quote-deposit-label">
                <Choice<'percent' | 'amount'> value={s.depositMode}
                  options={[['percent', 'Share of the total'], ['amount', 'Fixed amount']]}
                  onChange={v => onChange({ depositMode: v, depositValue: '' })} />
              </div>
              <div className="mt-2 w-40">
                {s.depositMode === 'percent' ? (
                  <Unit id="quote-deposit" unit="%" label="Deposit percent" value={s.depositValue} placeholder="25"
                    bad={isBadPct(s.depositValue, 100)} onChange={v => onChange({ depositValue: v })} />
                ) : (
                  <Money id="quote-deposit" label="Deposit amount" value={s.depositValue} placeholder="200"
                    bad={isBadAmount(s.depositValue)} onChange={v => onChange({ depositValue: v })} />
                )}
              </div>
            </div>
          </Section>

          <Section title="Note to the client" hint="Printed on the quote: how long it's good for, what's included.">
            <label htmlFor="quote-message" className="sr-only">Note to the client</label>
            <textarea id="quote-message" className="input-field min-h-24" value={s.message} maxLength={4000}
              onChange={e => onChange({ message: e.target.value })} />
          </Section>
        </div>
      </div>

      <ConfirmModal
        open={confirmDelete}
        title="Delete this quote?"
        message={liveInvoice ? `Invoice ${liveInvoice.invoice_number || `#${liveInvoice.id}`} made from it stays.` : 'This can\u2019t be undone.'}
        onConfirm={remove}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

