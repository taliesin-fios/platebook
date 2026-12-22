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
  type PricingWarning,
  type RoundTo,
  type ServingStyle,
  type Tier,
  type TierShape,
  type TierSize,
  MAX_MARGIN_PCT,
  isUnreadable,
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
const STARTING_LABOR: LaborLine[] = [
  { name: 'Planning and client messages', hours: '' },
  { name: 'Shopping', hours: '' },
  { name: 'Baking', hours: '' },
  { name: 'Filling, stacking and frosting', hours: '' },
  { name: 'Decorating', hours: '' },
  { name: 'Cleanup and packing', hours: '' },
];

const WARNING_TEXT: Record<PricingWarning, string> = {
  no_labor: 'Add your hours and hourly rate. Without them, this price doesn\u2019t pay you for your time.',
  no_overhead: 'No overhead yet. Rent, utilities, equipment and insurance cost something on every cake.',
  margin_capped: `Profit margin is capped at ${MAX_MARGIN_PCT}%.`,
  unreadable: 'A field marked in red isn\u2019t a number I can read, so it counts as 0. Type it like 1250 or 1,250.50.',
};

/** Marks a number field that holds text the calculator can't read (see `readNumber`). */
const INVALID = ' border-danger';
const invalid = (v: unknown) => ({ 'aria-invalid': isUnreadable(v) || undefined });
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
              {...invalid(l.amount)}
              className={`input-field pl-6${isUnreadable(l.amount) ? INVALID : ''}`}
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

function Breakdown({ r, servings }: { r: CakePricingResult; servings: number }) {
  const row = (label: string, cents: number, strong = false) => (
    <div className={`flex justify-between text-sm ${strong ? 'font-semibold text-navy' : 'text-gray-600'}`}>
      <span>{label}</span>
      <span>{fmtCents(cents)}</span>
    </div>
  );
  return (
    <div className="space-y-1.5">
      {row('Ingredients', r.ingredientsCents)}
      {row('Supplies and packaging', r.suppliesCents)}
      {row('Decorations and extras', r.decorationsCents)}
      {row(`Your time (${r.laborHours} h)`, r.laborCents)}
      {row('Overhead', r.overheadCents)}
      <div className="border-t border-gray-100 pt-1.5">{row('Cost to make', r.costCents, true)}</div>
      {row(`Profit (${r.marginPct}% margin)`, r.profitCents)}
      <div className="border-t border-gray-100 pt-1.5">{row('Cake price', r.cakePriceCents, true)}</div>
      {r.deliveryCents > 0 && row('Delivery', r.deliveryCents)}
      {r.deliveryCents > 0 && row('Total', r.totalCents, true)}
      {r.costPerServingCents !== null && (
        <p className="text-xs text-gray-500 pt-2">
          Cost per serving is {fmtCents(r.costPerServingCents)} across {servings} servings. Charging less than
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
  const [ingredients, setIngredients] = useState<CostLine[]>(STARTING_INGREDIENTS);
  const [supplies, setSupplies] = useState<CostLine[]>(STARTING_SUPPLIES);
  const [decorations, setDecorations] = useState<CostLine[]>([]);
  const [labor, setLabor] = useState<LaborLine[]>(STARTING_LABOR);
  const [hourlyRate, setHourlyRate] = useState(String(FALLBACK_DEFAULTS.hourly_rate));
  const [overheadMode, setOverheadMode] = useState<OverheadMode>(FALLBACK_DEFAULTS.overhead_mode);
  const [overheadPerCake, setOverheadPerCake] = useState('');
  const [overheadMonthly, setOverheadMonthly] = useState('');
  const [cakesPerMonth, setCakesPerMonth] = useState('');
  const [marginPct, setMarginPct] = useState(String(FALLBACK_DEFAULTS.margin_pct));
  const [deliveryFee, setDeliveryFee] = useState('');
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

  const result = useMemo(() => priceCake({
    servings,
    ingredients,
    supplies,
    decorations,
    labor,
    hourlyRate,
    overheadMode,
    overheadPerCake,
    overheadMonthly,
    cakesPerMonth,
    marginPct,
    deliveryFee,
    roundTo,
  }), [servings, ingredients, supplies, decorations, labor, hourlyRate, overheadMode, overheadPerCake,
    overheadMonthly, cakesPerMonth, marginPct, deliveryFee, roundTo]);

  const marginShown = Math.min(readNumber(marginPct) || 0, MAX_MARGIN_PCT);
  const markup = marginToMarkup(marginShown);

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
    // Within the ranges the server accepts (routes/settings.rs), so a value
    // the page itself accepts, such as a 95% margin it caps at 90%, still saves.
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
    const r = result;
    const notes = [
      `Priced with the cake calculator: cost ${fmtCents(r.costCents)}`,
      `(materials ${fmtCents(r.materialsCents)}, ${r.laborHours} h of your time ${fmtCents(r.laborCents)},`,
      `overhead ${fmtCents(r.overheadCents)}), profit ${fmtCents(r.profitCents)} at a ${r.marginPct}% margin.`,
    ].join(' ');
    setBusy('invoice');
    try {
      const inv = await apiCall<Invoice>('/api/invoices', 'POST', {
        status: 'draft',
        line_items: invoiceLines(describeCake(tiers, servings), r),
        internal_notes: notes,
      });
      navigate(`/invoices/${inv.id}`);
    } catch (err) {
      show(errorMessage(err) || 'Could not start the invoice', 'error');
      setBusy(null);
    }
  };

  return (
    <div className="page">
      <PageHeader title="Cake pricing" back="/costs" subtitle="What it costs to make, and what to charge" />

      <div className="px-4 pt-4 pb-28 md:grid md:grid-cols-[minmax(0,1fr)_320px] md:gap-4 md:items-start">
        {/* Live summary: first on a phone, a sticky side panel on a wide screen */}
        <aside className="card mb-4 md:mb-0 md:order-2 md:sticky md:top-20" aria-label="Suggested price">
          <div aria-live="polite">
          <div className="text-xs uppercase tracking-wide text-gray-500">Suggested price</div>
          <div className="text-3xl font-bold text-navy" data-testid="cake-price">{fmtCents(result.cakePriceCents)}</div>
          <div className="text-sm text-gray-600 mt-1 space-y-0.5">
            {result.perServingCents !== null && (
              <div>{fmtCents(result.perServingCents)} a serving · serves {servings}</div>
            )}
            {result.deliveryCents > 0 && <div>{fmtCents(result.totalCents)} with delivery</div>}
            {result.effectiveHourlyCents !== null && (
              <div>You earn about {fmtCents(result.effectiveHourlyCents)} an hour for {result.laborHours} h</div>
            )}
          </div>
          </div>
          {result.warnings.length > 0 && (
            <ul className="mt-3 space-y-1">
              {result.warnings.map(w => (
                <li key={w} className="text-xs text-terracotta bg-ivory border border-gray-200 rounded-lg px-2.5 py-1.5">{WARNING_TEXT[w]}</li>
              ))}
            </ul>
          )}
          <div className="mt-4 hidden md:block"><Breakdown r={result} servings={servings} /></div>
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              className="w-full py-3 bg-navy text-white rounded-xl font-semibold disabled:opacity-60"
              disabled={busy !== null || result.cakePriceCents <= 0}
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
              <p className="text-xs text-gray-400 mt-1">Leave blank to use the chart, or type your own count.</p>
            </div>
          </Section>

          <Section title="Ingredients" hint="What this cake uses, not what the packages cost. Half a bag of flour counts as half.">
            <CostLines idPrefix="ing" lines={ingredients} onChange={setIngredients} addLabel="Add an ingredient" placeholder="Ingredient" />
          </Section>

          <Section title="Supplies and packaging" hint="Boards, boxes, dowels, ribbon, cupcake liners.">
            <CostLines idPrefix="sup" lines={supplies} onChange={setSupplies} addLabel="Add a supply" placeholder="Supply" />
          </Section>

          <Section title="Decorations and extras" hint="Toppers, fresh flowers, gold leaf, sugar work you buy in.">
            <CostLines idPrefix="dec" lines={decorations} onChange={setDecorations} addLabel="Add a decoration" placeholder="Decoration" />
          </Section>

          <Section title="Your time" hint="Count every hour, from the first message to cleanup. Your time is a cost, not your profit.">
            <div className="space-y-2">
              {labor.map((l, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    aria-label={`Task ${i + 1} name`}
                    className="input-field flex-1 min-w-0"
                    value={l.name}
                    placeholder="Task"
                    onChange={e => setLabor(ls => ls.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                  />
                  <div className="relative w-24 shrink-0">
                    <input
                      aria-label={`${l.name || `Task ${i + 1}`} hours`}
                      className={`input-field pr-7${isUnreadable(l.hours) ? INVALID : ''}`}
                      {...invalid(l.hours)}
                      inputMode="decimal"
                      value={l.hours}
                      placeholder="0"
                      onChange={e => setLabor(ls => ls.map((x, j) => (j === i ? { ...x, hours: e.target.value } : x)))}
                    />
                    <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">h</span>
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ${l.name || `task ${i + 1}`}`}
                    className="text-gray-400 hover:text-danger px-1"
                    style={{ minHeight: 'auto' }}
                    onClick={() => setLabor(ls => ls.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="text-sm font-medium text-green-dark"
                style={{ minHeight: 'auto' }}
                onClick={() => setLabor(ls => [...ls, { name: '', hours: '' }])}
              >
                + Add a task
              </button>
            </div>
            <div className="mt-4">
              <Label htmlFor="cake-rate">Hourly rate</Label>
              <div className="relative">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                <input id="cake-rate" className={`input-field pl-6${isUnreadable(hourlyRate) ? INVALID : ''}`} {...invalid(hourlyRate)} inputMode="decimal" value={hourlyRate}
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
                <Label htmlFor="cake-overhead">Overhead for this cake</Label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                  <input id="cake-overhead" className={`input-field pl-6${isUnreadable(overheadPerCake) ? INVALID : ''}`} {...invalid(overheadPerCake)} inputMode="decimal" value={overheadPerCake}
                    placeholder="0.00" onChange={e => editOverheadPerCake(e.target.value)} />
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="cake-overhead-monthly">Monthly costs</Label>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                    <input id="cake-overhead-monthly" className={`input-field pl-6${isUnreadable(overheadMonthly) ? INVALID : ''}`} {...invalid(overheadMonthly)} inputMode="decimal" value={overheadMonthly}
                      placeholder="0.00" onChange={e => editOverheadMonthly(e.target.value)} />
                  </div>
                </div>
                <div>
                  <Label htmlFor="cake-per-month">Cakes a month</Label>
                  <input id="cake-per-month" className={`input-field${isUnreadable(cakesPerMonth) ? INVALID : ''}`} {...invalid(cakesPerMonth)} inputMode="numeric" value={cakesPerMonth}
                    placeholder="0" onChange={e => editCakesPerMonth(e.target.value)} />
                </div>
                <p className="col-span-2 text-xs text-gray-500">That's {fmtCents(result.overheadCents)} on each cake.</p>
              </div>
            )}
          </Section>

          <Section title="Profit and delivery">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="cake-margin">Profit margin</Label>
                <div className="relative">
                  <input id="cake-margin" className={`input-field pr-7${isUnreadable(marginPct) ? INVALID : ''}`} {...invalid(marginPct)} inputMode="decimal" value={marginPct}
                    onChange={e => editMargin(e.target.value)} />
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">%</span>
                </div>
              </div>
              <div>
                <Label htmlFor="cake-delivery">Delivery fee</Label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                  <input id="cake-delivery" className={`input-field pl-6${isUnreadable(deliveryFee) ? INVALID : ''}`} {...invalid(deliveryFee)} inputMode="decimal" value={deliveryFee}
                    placeholder="0.00" onChange={e => setDeliveryFee(e.target.value)} />
                </div>
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-2">
              Margin is the share of the price you keep after every cost, your wage included.
              {markup !== null && ` A ${marginShown}% margin is a ${markup}% markup on cost.`}
              {' '}Delivery is added on top, with no margin.
            </p>
            <div className="mt-4">
              <Label htmlFor="cake-round">Round the price up</Label>
              <select id="cake-round" className="input-field" value={roundTo}
                onChange={e => editRoundTo(Number(e.target.value) as RoundTo)}>
                {ROUND_TO_OPTIONS.map(o => <option key={o} value={o}>{ROUND_LABEL[o]}</option>)}
              </select>
            </div>
          </Section>

          <section className="card md:hidden" aria-label="Price breakdown">
            <h2 className="font-display text-base font-semibold text-green-dark mb-3">Breakdown</h2>
            <Breakdown r={result} servings={servings} />
          </section>
        </div>
      </div>
    </div>
  );
}
