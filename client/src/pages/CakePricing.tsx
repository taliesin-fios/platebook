// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useAppSettings } from '../App';
import { apiCall, errorMessage } from '../hooks/useApi';
import { fmtCents } from '../utils/money';
import type { Invoice } from '../types';
import {
  type CakePricingDefaults,
  type CakePricingResult,
  type CostLine,
  type LaborLine,
  type OverheadMode,
  type PricingError,
  type PricingWarning,
  type RoundTo,
  type ServingStyle,
  type Tier,
  type TierShape,
  type TierSize,
  MAX_MARGIN_PCT,
  isBadAmount,
  isBadCakesPerMonth,
  isBadCount,
  isBadMargin,
  isBadTaxRate,
  readNumber,
  FALLBACK_DEFAULTS,
  ROUND_TO_OPTIONS,
  TIER_SIZES,
  cakeServings,
  describeCake,
  invoiceLines,
  marginToMarkup,
  priceCake,
  resolveDefaults,
  tierServings,
} from '../utils/cakePricing';

const STARTING_INGREDIENTS: CostLine[] = [
  { name: 'Cake batter', amount: '' },
  { name: 'Frosting and filling', amount: '' },
];
const STARTING_SUPPLIES: CostLine[] = [
  { name: 'Cake board', amount: '' },
  { name: 'Box', amount: '' },
];
const STARTING_BATCH_LABOR: LaborLine[] = [
  { name: 'Shopping', hours: '' },
  { name: 'Baking', hours: '' },
  { name: 'Cleanup and packing', hours: '' },
];
const STARTING_ORDER_LABOR: LaborLine[] = [
  { name: 'Planning and client messages', hours: '' },
  { name: 'Filling, stacking and frosting', hours: '' },
  { name: 'Decorating', hours: '' },
];

const WARNING_TEXT: Record<PricingWarning, string> = {
  no_labor: 'Add your hours and hourly rate. Without them, this price doesn\u2019t pay you for your time.',
  no_overhead: 'No overhead yet. Rent, utilities, equipment and insurance cost something on every cake.',
  below_cost: 'The discount takes this below what it costs to make.',
};

/** What to fix when there is no price to show. */
const ERROR_TEXT: Record<PricingError, string> = {
  bad_number: 'A field marked in red isn\u2019t a number I can read, or is below zero. Type it like 1250 or 1,250.50.',
  margin: `Enter a profit margin from 0 to ${MAX_MARGIN_PCT}%. Use 0 to sell at cost.`,
  batch_yield: 'Enter how many cakes one batch makes: a whole number, 1 or more.',
  quantity: 'Enter how many cakes are in this order: a whole number, 1 or more.',
  cakes_per_month: 'Enter how many cakes you make a month, to spread your monthly costs over.',
  tax_rate: 'Enter a tax rate from 0 to 100%, or leave it blank.',
  discount: 'The discount is more than the price of the cakes.',
};

/** Class and state for a number field, marked in red when its value can't be used (! because .input-field sets its own border). */
const numField = (cls: string, bad: boolean) => ({
  className: `input-field${cls}${bad ? ' border-danger!' : ''}`,
  'aria-invalid': bad || undefined,
});
const ROUND_LABEL: Record<RoundTo, string> = { 0: 'To the cent', 1: 'Next $1', 5: 'Next $5', 10: 'Next $10' };

const Section = ({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) => (
  <section className="card">
    <h2 className="font-display text-base font-semibold text-green-dark mb-1">{title}</h2>
    {hint && <p className="text-xs text-gray-500 mb-3">{hint}</p>}
    {children}
  </section>
);

const Label = ({ htmlFor, children }: { htmlFor: string; children: ReactNode }) => (
  <label htmlFor={htmlFor} className="block text-sm font-medium text-gray-700 mb-1.5">{children}</label>
);

/** A row of name + dollar amount lines, with add and remove. */
function CostLines({ idPrefix, lines, onChange, addLabel, placeholder }: {
  idPrefix: string;
  lines: CostLine[];
  onChange: (lines: CostLine[]) => void;
  addLabel: string;
  placeholder: string;
}) {
  const update = (i: number, patch: Partial<CostLine>) =>
    onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="space-y-2">
      {lines.map((l, i) => (
        <div key={i} className="flex items-center gap-2">
          <input
            aria-label={`${placeholder} ${i + 1} name`}
            className="input-field flex-1 min-w-0"
            value={l.name}
            placeholder={placeholder}
            onChange={e => update(i, { name: e.target.value })}
          />
          <div className="relative w-28 shrink-0">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
            <input
              id={`${idPrefix}-${i}`}
              aria-label={`${l.name || `${placeholder} ${i + 1}`} cost`}
              {...numField(' pl-6', isBadAmount(l.amount))}
              inputMode="decimal"
              value={l.amount}
              placeholder="0.00"
              onChange={e => update(i, { amount: e.target.value })}
            />
          </div>
          <button
            type="button"
            aria-label={`Remove ${l.name || `${placeholder.toLowerCase()} ${i + 1}`}`}
            className="text-gray-400 hover:text-danger px-1"
            style={{ minHeight: 'auto' }}
            onClick={() => onChange(lines.filter((_, j) => j !== i))}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="text-sm font-medium text-green-dark"
        style={{ minHeight: 'auto' }}
        onClick={() => onChange([...lines, { name: '', amount: '' }])}
      >
        + {addLabel}
      </button>
    </div>
  );
}

/** A row of task + hours lines, with add and remove. */
function LaborLines({ lines, onChange, addLabel, placeholder }: {
  lines: LaborLine[];
  onChange: (lines: LaborLine[]) => void;
  addLabel: string;
  placeholder: string;
}) {
  const update = (i: number, patch: Partial<LaborLine>) =>
    onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="space-y-2">
      {lines.map((l, i) => (
        <div key={i} className="flex items-center gap-2">
          <input
            aria-label={`${placeholder} ${i + 1} name`}
            className="input-field flex-1 min-w-0"
            value={l.name}
            placeholder={placeholder}
            onChange={e => update(i, { name: e.target.value })}
          />
          <div className="relative w-24 shrink-0">
            <input
              aria-label={`${l.name || `${placeholder} ${i + 1}`} hours`}
              {...numField(' pr-7', isBadAmount(l.hours))}
              inputMode="decimal"
              value={l.hours}
              placeholder="0"
              onChange={e => update(i, { hours: e.target.value })}
            />
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">h</span>
          </div>
          <button
            type="button"
            aria-label={`Remove ${l.name || `${placeholder.toLowerCase()} ${i + 1}`}`}
            className="text-gray-400 hover:text-danger px-1"
            style={{ minHeight: 'auto' }}
            onClick={() => onChange(lines.filter((_, j) => j !== i))}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="text-sm font-medium text-green-dark"
        style={{ minHeight: 'auto' }}
        onClick={() => onChange([...lines, { name: '', hours: '' }])}
      >
        + {addLabel}
      </button>
    </div>
  );
}

function Breakdown({ r, servings }: { r: CakePricingResult; servings: number }) {
  const row = (label: string, cents: number, strong = false) => (
    <div className={`flex justify-between gap-3 text-sm ${strong ? 'font-semibold text-navy' : 'text-gray-600'}`}>
      <span>{label}</span>
      <span>{fmtCents(cents)}</span>
    </div>
  );
  const many = r.quantity > 1;
  const extras = r.discountCents > 0 || r.deliveryCents > 0 || r.taxCents > 0;
  return (
    <div className="space-y-1.5">
      {row('Ingredients', r.ingredientsCents)}
      {row('Supplies and packaging', r.suppliesCents)}
      {row('Decorations and extras', r.decorationsCents)}
      {row(`Your time (${r.laborHours} h)`, r.laborCents)}
      {row('Overhead', r.overheadCents)}
      <div className="border-t border-gray-100 pt-1.5">{row('Cost to make (break-even)', r.costCents, true)}</div>
      {many && row('Break-even per cake', r.costPerCakeCents)}
      {row(`Profit (${r.marginPct}% margin${r.markupPct !== null ? `, ${r.markupPct}% markup` : ''})`, r.profitCents)}
      <div className="border-t border-gray-100 pt-1.5">
        {row(many ? `${r.quantity} cakes at ${fmtCents(r.cakePriceCents)}` : 'Cake price', r.cakesCents, true)}
      </div>
      {r.discountCents > 0 && row('Discount', -r.discountCents)}
      {r.deliveryCents > 0 && row('Delivery', r.deliveryCents)}
      {r.taxCents > 0 && row('Tax', r.taxCents)}
      {extras && row('Total', r.totalCents, true)}
      {r.batchYield > 1 && (
        <p className="text-xs text-gray-500 pt-2">
          One batch of {r.batchYield} costs {fmtCents(r.batchCostCents)} in ingredients and batch time.
        </p>
      )}
      {r.costPerServingCents !== null && (
        <p className="text-xs text-gray-500 pt-2">
          Cost per serving is {fmtCents(r.costPerServingCents)} across {servings * r.quantity} servings. Charging less than
          that loses money on every slice.
        </p>
      )}
    </div>
  );
}

export default function CakePricing() {
  const navigate = useNavigate();
  const { show } = useToast();
  const appSettings = useAppSettings();

  const [tiers, setTiers] = useState<Tier[]>([{ shape: 'round', size: 8 }]);
  const [servingStyle, setServingStyle] = useState<ServingStyle>('party');
  const [servingsOverride, setServingsOverride] = useState('');
  const [batchYield, setBatchYield] = useState('1');
  const [quantity, setQuantity] = useState('1');
  const [ingredients, setIngredients] = useState<CostLine[]>(STARTING_INGREDIENTS);
  const [supplies, setSupplies] = useState<CostLine[]>(STARTING_SUPPLIES);
  const [decorations, setDecorations] = useState<CostLine[]>([]);
  const [batchLabor, setBatchLabor] = useState<LaborLine[]>(STARTING_BATCH_LABOR);
  const [orderLabor, setOrderLabor] = useState<LaborLine[]>(STARTING_ORDER_LABOR);
  const [hourlyRate, setHourlyRate] = useState(String(FALLBACK_DEFAULTS.hourly_rate));
  const [overheadMode, setOverheadMode] = useState<OverheadMode>(FALLBACK_DEFAULTS.overhead_mode);
  const [overheadPerCake, setOverheadPerCake] = useState('');
  const [overheadMonthly, setOverheadMonthly] = useState('');
  const [cakesPerMonth, setCakesPerMonth] = useState('');
  const [marginPct, setMarginPct] = useState(String(FALLBACK_DEFAULTS.margin_pct));
  const [discount, setDiscount] = useState('');
  const [deliveryFee, setDeliveryFee] = useState('');
  const [taxRate, setTaxRate] = useState('');
  const [roundTo, setRoundTo] = useState<RoundTo>(FALLBACK_DEFAULTS.round_to);
  const [busy, setBusy] = useState<'save' | 'invoice' | null>(null);

  // The page starts from built-in rates; once settings load, the account's
  // saved defaults replace them, except in any field the chef already changed.
  const touched = useRef(new Set<string>());
  const touch = <T,>(key: string, set: (v: T) => void) => (v: T) => {
    touched.current.add(key);
    set(v);
  };
  const appliedDefaults = useRef(false);
  const settingsLoaded = appSettings.account_id !== undefined;
  useEffect(() => {
    if (appliedDefaults.current || !settingsLoaded) return;
    appliedDefaults.current = true;
    const d = resolveDefaults(appSettings.cake_pricing);
    const free = (key: string) => !touched.current.has(key);
    const amount = (v: number) => (v > 0 ? String(v) : '');
    if (free('hourly_rate')) setHourlyRate(String(d.hourly_rate));
    if (free('margin_pct')) setMarginPct(String(d.margin_pct));
    if (free('overhead_per_cake')) setOverheadPerCake(amount(d.overhead_per_cake));
    if (free('overhead_monthly')) setOverheadMonthly(amount(d.overhead_monthly));
    if (free('cakes_per_month')) setCakesPerMonth(amount(d.cakes_per_month));
    if (free('serving_style')) setServingStyle(d.serving_style);
    if (free('overhead_mode')) setOverheadMode(d.overhead_mode);
    if (free('round_to')) setRoundTo(d.round_to);
  }, [settingsLoaded, appSettings.cake_pricing]);
  const editRate = touch('hourly_rate', setHourlyRate);
  const editMargin = touch('margin_pct', setMarginPct);
  const editOverheadPerCake = touch('overhead_per_cake', setOverheadPerCake);
  const editOverheadMonthly = touch('overhead_monthly', setOverheadMonthly);
  const editCakesPerMonth = touch('cakes_per_month', setCakesPerMonth);
  const editServingStyle = touch('serving_style', setServingStyle);
  const editOverheadMode = touch('overhead_mode', setOverheadMode);
  const editRoundTo = touch('round_to', setRoundTo);

  const chartServings = cakeServings(tiers, servingStyle);
  const overrideN = Math.floor(readNumber(servingsOverride));
  const servings = Number.isFinite(overrideN) && overrideN > 0 ? overrideN : chartServings;

  const outcome = useMemo(() => priceCake({
    servings,
    batchYield,
    quantity,
    ingredients,
    supplies,
    decorations,
    batchLabor,
    orderLabor,
    hourlyRate,
    overheadMode,
    overheadPerCake,
    overheadMonthly,
    cakesPerMonth,
    marginPct,
    discount,
    deliveryFee,
    taxRate,
    roundTo,
  }), [servings, batchYield, quantity, ingredients, supplies, decorations, batchLabor, orderLabor, hourlyRate,
    overheadMode, overheadPerCake, overheadMonthly, cakesPerMonth, marginPct, discount, deliveryFee, taxRate, roundTo]);
  const result = outcome.ok ? outcome : null;
  const badCakesPerMonth = isBadCakesPerMonth(cakesPerMonth, overheadMonthly);
  // The order's share of batches, when it isn't a whole number of them.
  const batches = result && result.quantity % result.batchYield !== 0
    ? Math.round((result.quantity / result.batchYield) * 100) / 100
    : null;

  const marginShown = readNumber(marginPct);
  const markup = isBadMargin(marginPct) ? null : marginToMarkup(marginShown);

  const updateTier = (i: number, patch: Partial<Tier>) =>
    setTiers(ts => ts.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const addTier = () => setTiers(ts => {
    // A new tier goes on top, one size smaller than the current top tier.
    const top = ts[ts.length - 1];
    const smaller = TIER_SIZES.filter(s => !top || s < top.size);
    const size = smaller.length ? smaller[smaller.length - 1] : TIER_SIZES[0];
    return [...ts, { shape: top?.shape ?? 'round', size }];
  });

  const saveDefaults = async () => {
    // Only the fields saved here matter: a half-typed ingredient doesn't stop it.
    const badOverhead = overheadMode === 'monthly'
      ? isBadAmount(overheadMonthly) || badCakesPerMonth
      : isBadAmount(overheadPerCake);
    if (isBadAmount(hourlyRate) || isBadMargin(marginPct) || badOverhead) {
      show('Fix your hourly rate, overhead or margin first', 'error');
      return;
    }
    // Within the ranges the server accepts (routes/settings.rs).
    const num = (v: string, max: number) => {
      const n = readNumber(v);
      return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : undefined;
    };
    const body: CakePricingDefaults = {
      hourly_rate: num(hourlyRate, 1000),
      margin_pct: num(marginPct, MAX_MARGIN_PCT),
      serving_style: servingStyle,
      round_to: roundTo,
      overhead_mode: overheadMode,
      overhead_per_cake: num(overheadPerCake, 10_000),
      overhead_monthly: num(overheadMonthly, 1_000_000),
      cakes_per_month: num(cakesPerMonth, 10_000),
    };
    setBusy('save');
    try {
      await apiCall('/api/settings', 'PUT', { cake_pricing: body });
      appSettings.refreshSettings?.();
      show('Saved as your cake pricing defaults', 'success');
    } catch (err) {
      show(errorMessage(err) || 'Could not save your defaults', 'error');
    } finally {
      setBusy(null);
    }
  };

  const startInvoice = async () => {
    if (!result) return;
    const r = result;
    const notes = [
      `Priced with the cake calculator: ${r.quantity > 1 ? `${r.quantity} cakes, ` : ''}cost ${fmtCents(r.costCents)}`,
      `(materials ${fmtCents(r.materialsCents)}, ${r.laborHours} h of your time ${fmtCents(r.laborCents)},`,
      `overhead ${fmtCents(r.overheadCents)}), profit ${fmtCents(r.profitCents)} at a ${r.marginPct}% margin${r.discountCents > 0 ? ' after the discount' : ''}.`,
    ].join(' ');
    setBusy('invoice');
    try {
      const inv = await apiCall<Invoice>('/api/invoices', 'POST', {
        status: 'draft',
        line_items: invoiceLines(describeCake(tiers, servings, r.quantity), r),
        tax_rate: readNumber(taxRate) || 0,
        internal_notes: notes,
      });
      navigate(`/invoices/${inv.id}`);
    } catch (err) {
      show(errorMessage(err) || 'Could not start the invoice', 'error');
      setBusy(null);
    }
  };

  return (
    <div className="page md:overflow-visible!">
      <PageHeader title="Cake pricing" back="/costs" subtitle="What it costs to make, and what to charge" />

      <div className="px-4 pt-4 pb-28 md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-4 md:items-start">
        {/* Live summary: first on a phone, a sticky side panel on a wide screen */}
        <aside className="card mb-4 md:mb-0 md:order-2 md:sticky md:top-20" aria-label="Suggested price">
          <div aria-live="polite">
          <div className="text-xs uppercase tracking-wide text-gray-500">
            {result && result.quantity > 1 ? 'Suggested price per cake' : 'Suggested price'}
          </div>
          <div className="text-3xl font-bold text-navy" data-testid="cake-price">{result ? fmtCents(result.cakePriceCents) : '—'}</div>
          {result ? (
            <div className="text-sm text-gray-600 mt-1 space-y-0.5">
              {result.quantity > 1 && <div>{fmtCents(result.cakesCents)} for {result.quantity} cakes</div>}
              {result.perServingCents !== null && (
                <div>{fmtCents(result.perServingCents)} a serving · serves {servings}{result.quantity > 1 && ' each'}</div>
              )}
              <div>Break-even: {fmtCents(result.costPerCakeCents)}{result.quantity > 1 && ' a cake'}</div>
              {result.totalCents !== result.cakesCents && (
                <div data-testid="order-total">
                  {fmtCents(result.totalCents)} total with {[
                    result.discountCents > 0 && 'discount',
                    result.deliveryCents > 0 && 'delivery',
                    result.taxCents > 0 && 'tax',
                  ].filter(Boolean).join(', ')}
                </div>
              )}
              {result.effectiveHourlyCents !== null && (
                <div>You earn about {fmtCents(result.effectiveHourlyCents)} an hour for {result.laborHours} h</div>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-600 mt-1">Fix this to see a price:</p>
          )}
          </div>
          {!outcome.ok && (
            <ul className="mt-3 space-y-1">
              {outcome.errors.map(e => (
                <li key={e} className="text-xs text-danger bg-ivory border border-gray-200 rounded-lg px-2.5 py-1.5">{ERROR_TEXT[e]}</li>
              ))}
            </ul>
          )}
          {result && result.warnings.length > 0 && (
            <ul className="mt-3 space-y-1">
              {result.warnings.map(w => (
                <li key={w} className="text-xs text-terracotta bg-ivory border border-gray-200 rounded-lg px-2.5 py-1.5">{WARNING_TEXT[w]}</li>
              ))}
            </ul>
          )}
          {result && <div className="mt-4 hidden md:block"><Breakdown r={result} servings={servings} /></div>}
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              className="w-full py-3 bg-navy text-white rounded-xl font-semibold disabled:opacity-60"
              disabled={busy !== null || !result || result.cakePriceCents <= 0}
              onClick={startInvoice}
            >
              {busy === 'invoice' ? 'Starting…' : 'Start an invoice draft'}
            </button>
            <button
              type="button"
              className="w-full py-2.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm disabled:opacity-60"
              disabled={busy !== null}
              onClick={saveDefaults}
            >
              {busy === 'save' ? 'Saving…' : 'Save my rates as defaults'}
            </button>
          </div>
        </aside>

        <div className="space-y-4 md:order-1">
          <Section title="The cake" hint="Servings come from a standard serving chart for 4-inch-tall, two-layer tiers.">
            <div className="space-y-2">
              {tiers.map((t, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="hidden sm:inline text-sm text-gray-500 w-14 shrink-0">Tier {i + 1}</span>
                  <select
                    aria-label={`Tier ${i + 1} shape`}
                    className="input-field flex-1 min-w-0"
                    value={t.shape}
                    onChange={e => updateTier(i, { shape: e.target.value as TierShape })}
                  >
                    <option value="round">Round</option>
                    <option value="square">Square</option>
                  </select>
                  <select
                    aria-label={`Tier ${i + 1} size`}
                    className="input-field flex-1 min-w-0"
                    value={t.size}
                    onChange={e => updateTier(i, { size: Number(e.target.value) as TierSize })}
                  >
                    {TIER_SIZES.map(s => <option key={s} value={s}>{s} in</option>)}
                  </select>
                  <span className="text-xs text-gray-400 w-10 shrink-0 text-right">{tierServings(t, servingStyle)}</span>
                  <button
                    type="button"
                    aria-label={`Remove tier ${i + 1}`}
                    className="text-gray-400 hover:text-danger px-1 disabled:opacity-30"
                    style={{ minHeight: 'auto' }}
                    disabled={tiers.length === 1}
                    onClick={() => setTiers(ts => ts.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </div>
              ))}
              {tiers.length < 6 && (
                <button type="button" className="text-sm font-medium text-green-dark" style={{ minHeight: 'auto' }} onClick={addTier}>
                  + Add a tier
                </button>
              )}
            </div>

            <fieldset className="mt-4">
              <legend className="text-sm font-medium text-gray-700 mb-1.5">Slice size</legend>
              <div className="flex gap-2">
                {(['party', 'wedding'] as const).map(style => (
                  <button
                    key={style}
                    type="button"
                    aria-pressed={servingStyle === style}
                    onClick={() => editServingStyle(style)}
                    className={`flex-1 px-3 py-2 rounded-xl text-sm font-medium border ${
                      servingStyle === style ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-200'
                    }`}
                  >
                    {style === 'party' ? 'Party (1½ × 2 in)' : 'Wedding (1 × 2 in)'}
                  </button>
                ))}
              </div>
            </fieldset>

            <div className="mt-4">
              <Label htmlFor="cake-servings">Servings</Label>
              <input
                id="cake-servings"
                className="input-field"
                inputMode="numeric"
                value={servingsOverride}
                placeholder={`${chartServings} from the chart`}
                onChange={e => setServingsOverride(e.target.value)}
              />
              <p className="text-xs text-gray-400 mt-1">For one cake. Leave blank to use the chart, or type your own count.</p>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="cake-quantity">Cakes in this order</Label>
                <input id="cake-quantity" {...numField('', isBadCount(quantity))} inputMode="numeric" value={quantity}
                  onChange={e => setQuantity(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="cake-yield">Cakes per batch</Label>
                <input id="cake-yield" {...numField('', isBadCount(batchYield))} inputMode="numeric" value={batchYield}
                  onChange={e => setBatchYield(e.target.value)} />
              </div>
              {batches !== null && (
                <p className="col-span-2 text-xs text-gray-500">
                  This order uses {batches} batches, and the price covers only that share. If you won’t sell the
                  rest, lower the cakes per batch to the number you will sell.
                </p>
              )}
            </div>
          </Section>

          <Section title="Ingredients" hint="For one batch: what it uses, not what the packages cost. Half a bag of flour counts as half.">
            <CostLines idPrefix="ing" lines={ingredients} onChange={setIngredients} addLabel="Add an ingredient" placeholder="Ingredient" />
          </Section>

          <Section title="Supplies and packaging" hint="For each cake: boards, boxes, dowels, ribbon, liners.">
            <CostLines idPrefix="sup" lines={supplies} onChange={setSupplies} addLabel="Add a supply" placeholder="Supply" />
          </Section>

          <Section title="Decorations and extras" hint="For the whole order: toppers, fresh flowers, gold leaf, sugar work you buy in.">
            <CostLines idPrefix="dec" lines={decorations} onChange={setDecorations} addLabel="Add a decoration" placeholder="Decoration" />
          </Section>

          <Section title="Your time" hint="Count every hour, from the first message to cleanup. Your time is a cost, not your profit.">
            <h3 className="text-sm font-medium text-gray-700 mb-1.5">For one batch</h3>
            <LaborLines lines={batchLabor} onChange={setBatchLabor} addLabel="Add a batch task" placeholder="Batch task" />
            <h3 className="text-sm font-medium text-gray-700 mt-4 mb-1.5">For the whole order</h3>
            <LaborLines lines={orderLabor} onChange={setOrderLabor} addLabel="Add an order task" placeholder="Order task" />
            <div className="mt-4">
              <Label htmlFor="cake-rate">Hourly rate</Label>
              <div className="relative">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                <input id="cake-rate" {...numField(' pl-6', isBadAmount(hourlyRate))} inputMode="decimal" value={hourlyRate}
                  onChange={e => editRate(e.target.value)} />
              </div>
            </div>
          </Section>

          <Section title="Overhead" hint="Rent, utilities, equipment wear, insurance, licenses and software.">
            <div className="flex gap-2 mb-3">
              {(['per_cake', 'monthly'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={overheadMode === mode}
                  onClick={() => editOverheadMode(mode)}
                  className={`flex-1 px-3 py-2 rounded-xl text-sm font-medium border ${
                    overheadMode === mode ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-200'
                  }`}
                >
                  {mode === 'per_cake' ? 'Per cake' : 'From monthly costs'}
                </button>
              ))}
            </div>
            {overheadMode === 'per_cake' ? (
              <div>
                <Label htmlFor="cake-overhead">Overhead for each cake</Label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                  <input id="cake-overhead" {...numField(' pl-6', isBadAmount(overheadPerCake))} inputMode="decimal" value={overheadPerCake}
                    placeholder="0.00" onChange={e => editOverheadPerCake(e.target.value)} />
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="cake-overhead-monthly">Monthly costs</Label>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                    <input id="cake-overhead-monthly" {...numField(' pl-6', isBadAmount(overheadMonthly))} inputMode="decimal" value={overheadMonthly}
                      placeholder="0.00" onChange={e => editOverheadMonthly(e.target.value)} />
                  </div>
                </div>
                <div>
                  <Label htmlFor="cake-per-month">Cakes a month</Label>
                  <input id="cake-per-month" {...numField('', badCakesPerMonth)} inputMode="numeric" value={cakesPerMonth}
                    placeholder="0" onChange={e => editCakesPerMonth(e.target.value)} />
                </div>
                {result && <p className="col-span-2 text-xs text-gray-500">That's {fmtCents(result.overheadPerCakeCents)} on each cake.</p>}
              </div>
            )}
          </Section>

          <Section title="Profit, delivery and tax">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="cake-margin">Profit margin</Label>
                <div className="relative">
                  <input id="cake-margin" {...numField(' pr-7', isBadMargin(marginPct))} inputMode="decimal" value={marginPct}
                    onChange={e => editMargin(e.target.value)} />
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">%</span>
                </div>
              </div>
              <div>
                <Label htmlFor="cake-delivery">Delivery fee</Label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                  <input id="cake-delivery" {...numField(' pl-6', isBadAmount(deliveryFee))} inputMode="decimal" value={deliveryFee}
                    placeholder="0.00" onChange={e => setDeliveryFee(e.target.value)} />
                </div>
              </div>
              <div>
                <Label htmlFor="cake-discount">Discount</Label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                  <input id="cake-discount" {...numField(' pl-6', isBadAmount(discount) || (!outcome.ok && outcome.errors.includes('discount')))} inputMode="decimal" value={discount}
                    placeholder="0.00" onChange={e => setDiscount(e.target.value)} />
                </div>
              </div>
              <div>
                <Label htmlFor="cake-tax">Tax rate</Label>
                <div className="relative">
                  <input id="cake-tax" {...numField(' pr-7', isBadTaxRate(taxRate))} inputMode="decimal" value={taxRate}
                    placeholder="0" onChange={e => setTaxRate(e.target.value)} />
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">%</span>
                </div>
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-2">
              Margin is the share of the price you keep after every cost, your wage included.
              {markup !== null && ` A ${marginShown}% margin is a ${markup}% markup on cost.`}
              {' '}The Costs page counts only ingredients, so its margin reads higher.
            </p>
            <p className="text-xs text-gray-500 mt-2">
              Discount, delivery and tax are for the whole order. Delivery has no margin added. Tax applies to
              everything, delivery included, as it does on your invoices.
            </p>
            <div className="mt-4">
              <Label htmlFor="cake-round">Round the price up</Label>
              <select id="cake-round" className="input-field" value={roundTo}
                onChange={e => editRoundTo(Number(e.target.value) as RoundTo)}>
                {ROUND_TO_OPTIONS.map(o => <option key={o} value={o}>{ROUND_LABEL[o]}</option>)}
              </select>
            </div>
          </Section>

          {result && (
            <section className="card md:hidden" aria-label="Price breakdown">
              <h2 className="font-display text-base font-semibold text-green-dark mb-3">Breakdown</h2>
              <Breakdown r={result} servings={servings} />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
