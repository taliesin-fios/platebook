// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import CakeCalculatorForm, { PriceSummary } from '../components/CakeCalculatorForm';
import TryDemoButton from '../components/TryDemoButton';
import { useToast } from '../components/Toast';
import { useAuth } from '../App';
import { APP_AUTHOR, APP_NAME, APP_REPO_URL } from '../constants';
import { useSignupStatus } from '../hooks/useSignupOpen';
import { priceCake } from '../utils/cakePricing';
import {
  type CakeCalcState,
  type QuoteDetails,
  STARTING_STATE,
  fmtQuoteDate,
  parseSavedState,
  quoteLines,
  quoteText,
  stateToInput,
} from '../utils/cakeCalculatorState';

/**
 * The free cake price calculator: the same math and form as Costs → Price a
 * cake, for anyone, with no account. Nothing is sent to the server; what's
 * typed is kept only in this browser (localStorage) so it's there next time.
 */

const STATE_KEY = 'platebook.cakeCalculator.v1';
const QUOTE_KEY = 'platebook.cakeQuote.v1';
const EMPTY_QUOTE: QuoteDetails = { businessName: '', customerName: '', eventDate: '' };

// The server sends these same tags for link previews: keep in step with
// CAKE_CALCULATOR in server-rs/src/page_meta.rs.
const TITLE = `Free cake price calculator | ${APP_NAME}`;
const DESCRIPTION = 'Price a custom cake from what it really costs: ingredients, supplies, your time, overhead and profit, '
  + 'with servings by tier, delivery, tax, deposit and a customer quote. Free, no sign-up.';
// index.html's own title and description, put back when the page closes. On a
// direct visit the server already sent the cake tags, so the values found on
// open aren't the app's.
const DEFAULT_TITLE = `${APP_NAME} — for home & personal chefs`;
const DEFAULT_DESCRIPTION = 'Menustead keeps each client household’s allergies and preferences, scaled recipes, '
  + 'cook-day grocery lists, meal-plan PDFs and invoices in one place for home and personal chefs. '
  + 'It’s self-hostable and source-available, with an optional public demo.';

// Browsers can refuse storage (private windows, blocked site data): then the
// calculator still works, it just starts fresh next time.
function load(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Nothing to do: it just won't be remembered.
  }
}

function loadQuote(): QuoteDetails {
  try {
    const raw = JSON.parse(load(QUOTE_KEY) || 'null') as Record<string, unknown> | null;
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
    if (!raw || typeof raw !== 'object') return EMPTY_QUOTE;
    return {
      businessName: text(raw.businessName, 120),
      customerName: text(raw.customerName, 120),
      eventDate: /^\d{4}-\d{2}-\d{2}$/.test(text(raw.eventDate, 10)) ? text(raw.eventDate, 10) : '',
    };
  } catch {
    return EMPTY_QUOTE;
  }
}

/** Sets the page's title and description while it's open, for search results and shared links. */
function usePageMeta(title: string, description: string) {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    document.title = title;
    if (meta) meta.content = description;
    return () => {
      document.title = DEFAULT_TITLE;
      if (meta) meta.content = DEFAULT_DESCRIPTION;
    };
  }, [title, description]);
}

export default function CakePriceCalculator() {
  usePageMeta(TITLE, DESCRIPTION);
  const { show } = useToast();
  const { open: signupOpen, demo } = useSignupStatus();
  const { chef } = useAuth();

  const [state, setState] = useState<CakeCalcState>(() => parseSavedState(load(STATE_KEY)));
  const [quote, setQuote] = useState<QuoteDetails>(loadQuote);
  useEffect(() => { save(STATE_KEY, JSON.stringify(state)); }, [state]);
  useEffect(() => { save(QUOTE_KEY, JSON.stringify(quote)); }, [quote]);

  const outcome = useMemo(() => priceCake(stateToInput(state)), [state]);
  const lines = outcome.ok ? quoteLines(state, outcome) : [];
  const noQuote = !outcome.ok || outcome.cakePriceCents <= 0;
  const onChange = (patch: Partial<CakeCalcState>) => setState(s => ({ ...s, ...patch }));

  const startOver = () => {
    if (!window.confirm('Clear everything you typed and start over?')) return;
    setState(STARTING_STATE);
    setQuote(EMPTY_QUOTE);
  };

  const copyQuote = async () => {
    if (!outcome.ok) return;
    try {
      await navigator.clipboard.writeText(quoteText(state, outcome, quote));
      show('Quote copied. Paste it into a message or email.', 'success');
    } catch {
      show('Your browser didn\u2019t let me copy. Select the quote and copy it instead.', 'error');
    }
  };

  const quoteHead = (
    <>
      <div className="font-display text-xl font-semibold text-green-dark">
        {quote.businessName.trim() ? `Cake quote from ${quote.businessName.trim()}` : 'Cake quote'}
      </div>
      {quote.customerName.trim() && <div className="text-sm text-gray-600">For {quote.customerName.trim()}</div>}
      {fmtQuoteDate(quote.eventDate) && <div className="text-sm text-gray-600">Event date: {fmtQuoteDate(quote.eventDate)}</div>}
    </>
  );
  const quoteTable = !outcome.ok ? (
    <p className="mt-3 text-sm text-gray-600">No price yet: something above needs fixing first.</p>
  ) : (
    <dl className="mt-3 space-y-1.5">
      {lines.map(([label, amount]) => (
        <div key={label} className={`flex justify-between gap-3 text-sm ${label === 'Total' ? 'font-semibold text-navy border-t border-gray-200 pt-1.5' : 'text-gray-700'}`}>
          <dt>{label}</dt>
          <dd>{amount}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <div className="min-h-dvh bg-ivory font-sans text-olive">
      <div className="cake-calc-screen">
        <header className="max-w-5xl mx-auto flex items-center justify-between px-4 py-5">
          <Link to="/welcome" className="font-display text-xl font-bold text-green-dark">🍳 {APP_NAME}</Link>
          {chef
            ? <Link to="/pricing/cake" className="text-sm font-semibold text-green-dark hover:underline">Open {APP_NAME}</Link>
            : <Link to="/login" className="text-sm font-semibold text-green-dark hover:underline">Sign in</Link>}
        </header>

        <main className="max-w-5xl mx-auto">
          <section className="px-4 pb-4">
            <h1 className="font-display text-3xl sm:text-4xl font-bold leading-tight text-olive">Free cake price calculator</h1>
            <p className="mt-3 text-sm sm:text-base text-gray-600 max-w-2xl">
              Price a custom cake from what it really costs to make: ingredients, supplies, your time and overhead,
              then the profit you want. Free, with no account. What you type stays in this browser, so it&rsquo;s
              here next time, and nothing is sent to us.
            </p>
          </section>

          <div className="px-4 pb-6 md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-4 md:items-start">
            <PriceSummary
              state={state}
              outcome={outcome}
              actions={<>
                <a href="#quote" className="w-full py-3 bg-navy text-white rounded-xl font-semibold text-center">
                  Make a customer quote
                </a>
                <button
                  type="button"
                  className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm"
                  onClick={startOver}
                >
                  Start over
                </button>
              </>}
            />
            <div className="space-y-4 md:order-1">
              <CakeCalculatorForm state={state} onChange={onChange} outcome={outcome} />

              <section id="quote" className="card scroll-mt-4" aria-labelledby="quote-title">
                <h2 id="quote-title" className="font-display text-base font-semibold text-green-dark mb-1">Customer quote</h2>
                <p className="text-xs text-gray-500 mb-3">What your customer sees: the cake and what they pay. Your costs, wage and margin stay off it.</p>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="quote-business" className="block text-sm font-medium text-gray-700 mb-1.5">Your business name</label>
                    <input id="quote-business" className="input-field" value={quote.businessName} maxLength={120}
                      onChange={e => setQuote(q => ({ ...q, businessName: e.target.value }))} />
                  </div>
                  <div>
                    <label htmlFor="quote-customer" className="block text-sm font-medium text-gray-700 mb-1.5">Customer</label>
                    <input id="quote-customer" className="input-field" value={quote.customerName} maxLength={120}
                      onChange={e => setQuote(q => ({ ...q, customerName: e.target.value }))} />
                  </div>
                  <div>
                    <label htmlFor="quote-date" className="block text-sm font-medium text-gray-700 mb-1.5">Event date</label>
                    <input id="quote-date" type="date" className="input-field" value={quote.eventDate}
                      onChange={e => setQuote(q => ({ ...q, eventDate: e.target.value }))} />
                  </div>
                </div>
                <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4" data-testid="quote-preview">
                  {quoteHead}
                  {quoteTable}
                </div>
                <div className="mt-3 flex flex-col sm:flex-row gap-2">
                  <button type="button" className="flex-1 py-2.5 bg-navy text-white rounded-xl font-semibold text-sm disabled:opacity-60"
                    disabled={noQuote} onClick={() => window.print()}>
                    Print or save as PDF
                  </button>
                  <button type="button" className="flex-1 py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
                    disabled={noQuote} onClick={copyQuote}>
                    Copy the quote
                  </button>
                </div>
              </section>

              <section className="card" aria-labelledby="how-title">
                <h2 id="how-title" className="font-display text-base font-semibold text-green-dark mb-2">How the price is worked out</h2>
                <ol className="list-decimal pl-5 space-y-1.5 text-sm text-gray-600">
                  <li><strong>Cost to make</strong> is ingredients, supplies and decorations, plus your hours at your hourly rate, plus a share of your overhead. When a batch makes several cakes, its ingredients and time are shared between them. This is your break-even.</li>
                  <li><strong>Price</strong> is that cost divided by (1 &minus; your profit margin), rounded up. A 30% margin means 30% of the price is profit, which is a 42.9% markup on cost.</li>
                  <li><strong>Discount, delivery and setup</strong> come next, then sales tax, then the deposit is worked out from the total.</li>
                </ol>
                <p className="text-xs text-gray-500 mt-3">
                  Your wage is a cost, not your profit: the margin is what the business keeps after paying you. Servings come
                  from a standard chart for 4-inch-tall, two-layer tiers; type your own count for sheet cakes or cupcakes.
                </p>
              </section>

              <section className="rounded-2xl bg-green-dark text-white p-5" aria-labelledby="cta-title">
                <h2 id="cta-title" className="font-display text-xl font-semibold">Price, book and invoice in one place</h2>
                <p className="mt-2 text-sm text-sage/90">
                  {APP_NAME} has this same calculator built in. It saves your rates and turns a price into an invoice
                  with one tap, next to your clients, online booking form, deposits and profit tracking.
                </p>
                <div className="mt-4 flex flex-col sm:flex-row gap-2">
                  {chef && (
                    <Link to="/pricing/cake" className="inline-flex justify-center px-5 py-3 rounded-xl bg-white text-green-dark font-semibold">
                      Open the calculator in {APP_NAME}
                    </Link>
                  )}
                  {!chef && demo && <TryDemoButton className="inline-flex justify-center px-5 py-3 rounded-xl bg-white text-green-dark font-semibold" />}
                  {!chef && signupOpen && (
                    <Link to="/signup" className="inline-flex justify-center px-5 py-3 rounded-xl bg-white text-green-dark font-semibold">
                      Create an account
                    </Link>
                  )}
                  {!chef && (
                    <Link to="/welcome" className="inline-flex justify-center px-5 py-3 rounded-xl border border-white/40 text-white font-semibold">
                      See what {APP_NAME} does
                    </Link>
                  )}
                </div>
              </section>
            </div>
          </div>
        </main>

        <footer className="text-center text-xs text-gray-500 py-6 px-4">
          <div>{APP_NAME} by <a href={APP_REPO_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">{APP_AUTHOR}</a></div>
          <div className="mt-2">
            Source-available under{' '}
            <a href={`${APP_REPO_URL}/blob/main/LICENSE`} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">PolyForm Shield 1.0.0</a>
            {' '}(not an OSI-approved open-source license).
          </div>
        </footer>
      </div>

      {/* What prints: the customer quote alone. */}
      <div className="cake-quote-print p-8 text-olive">
        {quoteHead}
        {quoteTable}
        <p className="mt-6 text-xs text-gray-500">Made with the free cake price calculator from {APP_NAME}.</p>
      </div>
    </div>
  );
}
