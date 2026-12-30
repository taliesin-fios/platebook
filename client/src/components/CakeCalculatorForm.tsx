// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { ReactNode } from 'react';
import { fmtCents } from '../utils/money';
import {
  type CakePricingOutcome,
  type CakePricingResult,
  type CostLine,
  type LaborLine,
  type PricingError,
  type PricingWarning,
  type RoundTo,
  type TierShape,
  type TierSize,
  MAX_MARGIN_PCT,
  MAX_TAX_PCT,
  ROUND_TO_OPTIONS,
  TIER_SIZES,
  isBadAmount,
  isBadCakesPerMonth,
  isBadCount,
  isBadMargin,
  isBadPackageSize,
  isBadPct,
  isBadServings,
  lineCents,
  marginToMarkup,
  readNumber,
  tierServings,
} from '../utils/cakePricing';
import { type CakeCalcState, stateServings } from '../utils/cakeCalculatorState';

/**
 * The cake calculator's form, live price and breakdown, shared by the
 * signed-in page and the free public one. Its field pieces (Section, Label,
 * Money, Unit, Choice) are shared with the event quote page. The parent owns the state and
 * the outcome, and adds its own buttons under the price (`actions`).
 */

const WARNING_TEXT: Record<PricingWarning, string> = {
  no_labor: 'Add your hours and hourly rate. Without them, this price doesn\u2019t pay you for your time.',
  no_overhead: 'No overhead yet. Rent, utilities, equipment and insurance cost something on every cake.',
  below_cost: 'The discount takes this below what it costs to make.',
};

/** What to fix when there is no price to show. */
const ERROR_TEXT: Record<PricingError, string> = {
  bad_number: 'A field marked in red isn\u2019t a number I can read, or is below zero. Type it like 1250 or 1,250.50.',
  package_size: 'Enter the package size, to work out the part you used.',
  servings: 'Enter servings as a whole number, or leave it blank to use the chart.',
  batch_yield: 'Enter how many cakes one batch makes: a whole number, 1 or more.',
  quantity: 'Enter how many cakes are in this order: a whole number, 1 or more.',
  cakes_per_month: 'Enter how many cakes you make a month, to spread your monthly costs over.',
  margin: `Enter a profit margin from 0 to ${MAX_MARGIN_PCT}%. Use 0 to sell at cost.`,
  tax: `Enter a sales tax from 0 to ${MAX_TAX_PCT}%, or leave it blank.`,
  deposit: 'Enter a deposit from 0 to 100%, or leave it blank.',
  discount: 'The discount is more than the price of the cakes.',
};

/** Class and state for a number field, marked in red when its value can't be used. */
export const numField = (cls: string, bad: boolean) => ({
  className: `input-field${cls}${bad ? ' border-danger' : ''}`,
  'aria-invalid': bad || undefined,
});
const ROUND_LABEL: Record<RoundTo, string> = { 0: 'To the cent', 1: 'Next $1', 5: 'Next $5', 10: 'Next $10' };

export const Section = ({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) => (
  <section className="card">
    <h2 className="font-display text-base font-semibold text-green-dark mb-1">{title}</h2>
    {hint && <p className="text-xs text-gray-500 mb-3">{hint}</p>}
    {children}
  </section>
);

export const Label = ({ htmlFor, children }: { htmlFor: string; children: ReactNode }) => (
  <label htmlFor={htmlFor} className="block text-sm font-medium text-gray-700 mb-1.5">{children}</label>
);

/** A dollar input with a "$" in front. */
export function Money({ id, value, onChange, label, placeholder = '0.00', bad = isBadAmount(value) }: {
  id: string; value: string; onChange: (v: string) => void; label?: string; placeholder?: string; bad?: boolean;
}) {
  return (
    <div className="relative">
      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
      <input id={id} aria-label={label} {...numField(' pl-6', bad)} inputMode="decimal"
        value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
    </div>
  );
}

/** A number input with a unit after it ("%", "h", "mi"). */
export function Unit({ id, value, onChange, unit, label, placeholder, inputMode = 'decimal', bad = isBadAmount(value) }: {
  id: string; value: string; onChange: (v: string) => void; unit: string; label?: string; placeholder?: string;
  inputMode?: 'decimal' | 'numeric'; bad?: boolean;
}) {
  return (
    <div className="relative">
      <input id={id} aria-label={label} {...numField(' pr-8', bad)} inputMode={inputMode}
        value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
      <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">{unit}</span>
    </div>
  );
}

export function Choice<T extends string>({ value, options, onChange }: {
  value: T; options: [T, string][]; onChange: (v: T) => void;
}) {
  return (
    <div className="flex gap-2">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v)}
          className={`flex-1 px-3 py-2 rounded-xl text-sm font-medium border ${
            value === v ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-200'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/**
 * Name + dollar amount lines, with add and remove. With `allowPackage`, a
 * line can work its cost out from the package instead ("$6 for 80 oz, 18 oz used").
 */
function CostLines({ idPrefix, lines, onChange, addLabel, placeholder, allowPackage = false }: {
  idPrefix: string;
  lines: CostLine[];
  onChange: (lines: CostLine[]) => void;
  addLabel: string;
  placeholder: string;
  allowPackage?: boolean;
}) {
  const update = (i: number, patch: Partial<CostLine>) =>
    onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="space-y-2">
      {lines.map((l, i) => {
        const name = l.name || `${placeholder} ${i + 1}`;
        return (
          <div key={i} className={l.pkg ? 'rounded-xl bg-ivory p-2 -mx-2' : undefined}>
            <div className="flex items-center gap-2">
              <input
                aria-label={`${placeholder} ${i + 1} name`}
                className="input-field flex-1 min-w-0"
                value={l.name}
                placeholder={placeholder}
                onChange={e => update(i, { name: e.target.value })}
              />
              {l.pkg ? (
                <output className="w-28 shrink-0 text-right text-sm font-medium text-navy pr-1" aria-label={`${name} cost`}>
                  {fmtCents(lineCents(l))}
                </output>
              ) : (
                <div className="w-28 shrink-0">
                  <Money id={`${idPrefix}-${i}`} label={`${name} cost`} value={String(l.amount)}
                    onChange={v => update(i, { amount: v })} />
                </div>
              )}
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
            {allowPackage && (
              <button
                type="button"
                className="mt-1 text-xs font-medium text-green-dark"
                style={{ minHeight: 'auto' }}
                onClick={() => update(i, { pkg: l.pkg ? undefined : { price: '', size: '', used: '' } })}
              >
                {l.pkg ? 'Type the cost instead' : `Work out ${l.name ? `the ${l.name.toLowerCase()}` : 'this'} from the package price`}
              </button>
            )}
            {l.pkg && (
              <div className="grid grid-cols-3 gap-2 mt-2">
                <div>
                  <Label htmlFor={`${idPrefix}-${i}-price`}>Package price</Label>
                  <Money id={`${idPrefix}-${i}-price`} label={`${name} package price`} value={String(l.pkg.price)}
                    onChange={v => update(i, { pkg: { ...l.pkg!, price: v } })} />
                </div>
                <div>
                  <Label htmlFor={`${idPrefix}-${i}-size`}>Package size</Label>
                  <input id={`${idPrefix}-${i}-size`} aria-label={`${name} package size`} {...numField('', isBadPackageSize(l.pkg))}
                    inputMode="decimal" value={String(l.pkg.size)} placeholder="80"
                    onChange={e => update(i, { pkg: { ...l.pkg!, size: e.target.value } })} />
                </div>
                <div>
                  <Label htmlFor={`${idPrefix}-${i}-used`}>Amount used</Label>
                  <input id={`${idPrefix}-${i}-used`} aria-label={`${name} amount used`} {...numField('', isBadAmount(l.pkg.used))}
                    inputMode="decimal" value={String(l.pkg.used)} placeholder="18"
                    onChange={e => update(i, { pkg: { ...l.pkg!, used: e.target.value } })} />
                </div>
                <p className="col-span-3 text-xs text-gray-500">Size and amount used in the same unit: ounces, grams, cups or eggs.</p>
              </div>
            )}
          </div>
        );
      })}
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

/** Task + hours lines, with add and remove. */
function LaborLines({ idPrefix, lines, onChange, addLabel, placeholder }: {
  idPrefix: string;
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
          <div className="w-24 shrink-0">
            <Unit id={`${idPrefix}-${i}`} label={`${l.name || `${placeholder} ${i + 1}`} hours`} unit="h" placeholder="0"
              value={String(l.hours)} onChange={v => update(i, { hours: v })} />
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

const hasExtras = (r: CakePricingResult) => r.discountCents > 0 || r.deliveryCents > 0 || r.setupCents > 0 || r.taxCents > 0;

export function Breakdown({ r, servings }: { r: CakePricingResult; servings: number }) {
  const row = (label: string, cents: number, strong = false) => (
    <div className={`flex justify-between gap-3 text-sm ${strong ? 'font-semibold text-navy' : 'text-gray-600'}`}>
      <span>{label}</span>
      <span>{fmtCents(cents)}</span>
    </div>
  );
  const many = r.quantity > 1;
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
      {r.setupCents > 0 && row('Setup', r.setupCents)}
      {r.taxCents > 0 && row('Sales tax', r.taxCents)}
      {hasExtras(r) && row('Customer pays', r.grandTotalCents, true)}
      {r.depositCents > 0 && row('Deposit to book', r.depositCents)}
      {r.depositCents > 0 && row('Balance due', r.balanceCents)}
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

/** The live price: first on a phone, a sticky side panel on a wide screen. */
export function PriceSummary({ state, outcome, actions }: {
  state: CakeCalcState; outcome: CakePricingOutcome; actions?: ReactNode;
}) {
  const { servings } = stateServings(state);
  const result = outcome.ok ? outcome : null;
  const many = result !== null && result.quantity > 1;
  return (
    <aside className="card mb-4 md:mb-0 md:order-2 md:sticky md:top-20" aria-label="Suggested price">
      <div aria-live="polite">
        <div className="text-xs uppercase tracking-wide text-gray-500">{many ? 'Suggested price per cake' : 'Suggested price'}</div>
        <div className="text-3xl font-bold text-navy" data-testid="cake-price">{result ? fmtCents(result.cakePriceCents) : '—'}</div>
        {result ? (
          <div className="text-sm text-gray-600 mt-1 space-y-0.5">
            {many && <div>{fmtCents(result.cakesCents)} for {result.quantity} cakes</div>}
            {result.perServingCents !== null && (
              <div>{fmtCents(result.perServingCents)} a serving · serves {servings}{many && ' each'}</div>
            )}
            <div>Break-even: {fmtCents(result.costPerCakeCents)}{many && ' a cake'}</div>
            {hasExtras(result) && <div>{fmtCents(result.grandTotalCents)} with {extrasLabel(result)}</div>}
            {result.depositCents > 0 && <div>{fmtCents(result.depositCents)} deposit to book</div>}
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
      {actions && <div className="mt-4 flex flex-col gap-2">{actions}</div>}
    </aside>
  );
}

/** "delivery", "delivery and tax", "delivery, setup and tax". */
function extrasLabel(r: CakePricingResult): string {
  const parts = [
    r.discountCents > 0 && 'discount',
    r.deliveryCents > 0 && 'delivery',
    r.setupCents > 0 && 'setup',
    r.taxCents > 0 && 'tax',
  ].filter(Boolean) as string[];
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
}

export default function CakeCalculatorForm({ state, onChange, outcome, marginNote }: {
  state: CakeCalcState;
  onChange: (patch: Partial<CakeCalcState>) => void;
  outcome: CakePricingOutcome;
  /** Added to the profit margin's explanation (how it compares with other margins the baker sees). */
  marginNote?: string;
}) {
  const s = state;
  const { servings, chartServings } = stateServings(s);
  const result = outcome.ok ? outcome : null;
  const badDiscount = isBadAmount(s.discount) || (!outcome.ok && outcome.errors.includes('discount'));
  const marginShown = readNumber(s.marginPct);
  const markup = isBadMargin(s.marginPct) ? null : marginToMarkup(marginShown);
  // The order's share of batches, when it isn't a whole number of them.
  const batches = result && result.quantity % result.batchYield !== 0
    ? Math.round((result.quantity / result.batchYield) * 100) / 100
    : null;

  const updateTier = (i: number, patch: Partial<CakeCalcState['tiers'][number]>) =>
    onChange({ tiers: s.tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)) });
  const addTier = () => {
    // A new tier goes on top, one size smaller than the current top tier.
    const top = s.tiers[s.tiers.length - 1];
    const smaller = TIER_SIZES.filter(size => !top || size < top.size);
    const size = smaller.length ? smaller[smaller.length - 1] : TIER_SIZES[0];
    onChange({ tiers: [...s.tiers, { shape: top?.shape ?? 'round', size }] });
  };

  return (
    <div className="space-y-4 md:order-1">
      <Section title="The cake" hint="Servings come from a standard serving chart for 4-inch-tall, two-layer tiers.">
        <div className="space-y-2">
          {s.tiers.map((t, i) => (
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
                {TIER_SIZES.map(size => <option key={size} value={size}>{size} in</option>)}
              </select>
              <span className="text-xs text-gray-400 w-10 shrink-0 text-right">{tierServings(t, s.servingStyle)}</span>
              <button
                type="button"
                aria-label={`Remove tier ${i + 1}`}
                className="text-gray-400 hover:text-danger px-1 disabled:opacity-30"
                style={{ minHeight: 'auto' }}
                disabled={s.tiers.length === 1}
                onClick={() => onChange({ tiers: s.tiers.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </div>
          ))}
          {s.tiers.length < 6 && (
            <button type="button" className="text-sm font-medium text-green-dark" style={{ minHeight: 'auto' }} onClick={addTier}>
              + Add a tier
            </button>
          )}
        </div>

        <fieldset className="mt-4">
          <legend className="text-sm font-medium text-gray-700 mb-1.5">Slice size</legend>
          <Choice value={s.servingStyle} onChange={v => onChange({ servingStyle: v })}
            options={[['party', 'Party (1½ × 2 in)'], ['wedding', 'Wedding (1 × 2 in)']]} />
        </fieldset>

        <div className="mt-4">
          <Label htmlFor="cake-servings">Servings</Label>
          <input
            id="cake-servings"
            {...numField('', isBadServings(s.servingsOverride))}
            inputMode="numeric"
            value={s.servingsOverride}
            placeholder={`${chartServings} from the chart`}
            onChange={e => onChange({ servingsOverride: e.target.value })}
          />
          <p className="text-xs text-gray-400 mt-1">For one cake. Leave blank to use the chart, or type your own count (sheet cakes, cupcakes).</p>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="cake-quantity">Cakes in this order</Label>
            <input id="cake-quantity" {...numField('', isBadCount(s.quantity))} inputMode="numeric" value={s.quantity}
              onChange={e => onChange({ quantity: e.target.value })} />
          </div>
          <div>
            <Label htmlFor="cake-yield">Cakes per batch</Label>
            <input id="cake-yield" {...numField('', isBadCount(s.batchYield))} inputMode="numeric" value={s.batchYield}
              onChange={e => onChange({ batchYield: e.target.value })} />
          </div>
          {batches !== null && (
            <p className="col-span-2 text-xs text-gray-500">
              This order uses {batches} batches, and the price covers only that share. If you won’t sell the
              rest, lower the cakes per batch to the number you will sell.
            </p>
          )}
        </div>
      </Section>

      <Section title="Ingredients" hint="For one batch: what it uses, not what the packages cost. Half a bag of flour counts as half, and the package price button works that out for you.">
        <CostLines idPrefix="ing" lines={s.ingredients} onChange={v => onChange({ ingredients: v })} addLabel="Add an ingredient" placeholder="Ingredient" allowPackage />
      </Section>

      <Section title="Supplies and packaging" hint="For each cake: boards, boxes, dowels, ribbon, cupcake liners.">
        <CostLines idPrefix="sup" lines={s.supplies} onChange={v => onChange({ supplies: v })} addLabel="Add a supply" placeholder="Supply" allowPackage />
      </Section>

      <Section title="Decorations and extras" hint="For the whole order: toppers, fresh flowers, gold leaf, sugar work you buy in.">
        <CostLines idPrefix="dec" lines={s.decorations} onChange={v => onChange({ decorations: v })} addLabel="Add a decoration" placeholder="Decoration" />
      </Section>

      <Section title="Your time" hint="Count every hour, from the first message to cleanup. A detailed design shows up here as more decorating hours. Your time is a cost, not your profit.">
        <h3 className="text-sm font-medium text-gray-700 mb-1.5">For one batch</h3>
        <LaborLines idPrefix="batch-labor" lines={s.batchLabor} onChange={v => onChange({ batchLabor: v })} addLabel="Add a batch task" placeholder="Batch task" />
        <h3 className="text-sm font-medium text-gray-700 mt-4 mb-1.5">For the whole order</h3>
        <LaborLines idPrefix="order-labor" lines={s.orderLabor} onChange={v => onChange({ orderLabor: v })} addLabel="Add an order task" placeholder="Order task" />
        <div className="mt-4">
          <Label htmlFor="cake-rate">Hourly rate</Label>
          <Money id="cake-rate" value={s.hourlyRate} placeholder="25" onChange={v => onChange({ hourlyRate: v })} />
        </div>
      </Section>

      <Section title="Overhead" hint="Rent, utilities, equipment wear, insurance, licenses and software.">
        <div className="mb-3">
          <Choice value={s.overheadMode} onChange={v => onChange({ overheadMode: v })}
            options={[['per_cake', 'Per cake'], ['monthly', 'From monthly costs']]} />
        </div>
        {s.overheadMode === 'per_cake' ? (
          <div>
            <Label htmlFor="cake-overhead">Overhead for each cake</Label>
            <Money id="cake-overhead" value={s.overheadPerCake} onChange={v => onChange({ overheadPerCake: v })} />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="cake-overhead-monthly">Monthly costs</Label>
              <Money id="cake-overhead-monthly" value={s.overheadMonthly} onChange={v => onChange({ overheadMonthly: v })} />
            </div>
            <div>
              <Label htmlFor="cake-per-month">Cakes a month</Label>
              <input id="cake-per-month" {...numField('', isBadCakesPerMonth(s.cakesPerMonth, s.overheadMonthly))} inputMode="numeric"
                value={s.cakesPerMonth} placeholder="0" onChange={e => onChange({ cakesPerMonth: e.target.value })} />
            </div>
            {result && <p className="col-span-2 text-xs text-gray-500">That's {fmtCents(result.overheadPerCakeCents)} on each cake.</p>}
          </div>
        )}
      </Section>

      <Section title="Profit">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="cake-margin">Profit margin</Label>
            <Unit id="cake-margin" unit="%" bad={isBadMargin(s.marginPct)} value={s.marginPct} onChange={v => onChange({ marginPct: v })} />
          </div>
          <div>
            <Label htmlFor="cake-round">Round the price up</Label>
            <select id="cake-round" className="input-field" value={s.roundTo}
              onChange={e => onChange({ roundTo: Number(e.target.value) as RoundTo })}>
              {ROUND_TO_OPTIONS.map(o => <option key={o} value={o}>{ROUND_LABEL[o]}</option>)}
            </select>
          </div>
        </div>
        <p className="text-xs text-gray-500 mt-2">
          Margin is the share of the price you keep after every cost, your wage included.
          {markup !== null && ` A ${marginShown}% margin is a ${markup}% markup on cost.`}
          {marginNote && ` ${marginNote}`}
        </p>
      </Section>

      <Section title="Discount, delivery, setup, tax and deposit" hint="For the whole order. Delivery and setup are added on top of the cake price, with no margin.">
        <fieldset>
          <legend className="text-sm font-medium text-gray-700 mb-1.5">Delivery</legend>
          <Choice value={s.deliveryMode} onChange={v => onChange({ deliveryMode: v })}
            options={[['flat', 'Flat fee'], ['miles', 'By the mile']]} />
        </fieldset>
        {s.deliveryMode === 'flat' ? (
          <div className="mt-3">
            <Label htmlFor="cake-delivery">Delivery fee</Label>
            <Money id="cake-delivery" value={s.deliveryFee} onChange={v => onChange({ deliveryFee: v })} />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 mt-3">
            <div>
              <Label htmlFor="cake-miles">Miles to the venue</Label>
              <Unit id="cake-miles" unit="mi" placeholder="0" value={s.deliveryMiles} onChange={v => onChange({ deliveryMiles: v })} />
            </div>
            <div>
              <Label htmlFor="cake-per-mile">Rate per mile</Label>
              <Money id="cake-per-mile" value={s.deliveryPerMile} onChange={v => onChange({ deliveryPerMile: v })} />
            </div>
            <label className="col-span-2 flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={s.roundTrip} onChange={e => onChange({ roundTrip: e.target.checked })} />
              Charge the drive back too
            </label>
            {result && <p className="col-span-2 text-xs text-gray-500">Delivery comes to {fmtCents(result.deliveryCents)}.</p>}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 mt-4">
          <div>
            <Label htmlFor="cake-setup">Setup fee</Label>
            <Money id="cake-setup" value={s.setupFee} onChange={v => onChange({ setupFee: v })} />
          </div>
          <div>
            <Label htmlFor="cake-discount">Discount</Label>
            <Money id="cake-discount" bad={badDiscount} value={s.discount} onChange={v => onChange({ discount: v })} />
          </div>
          <div>
            <Label htmlFor="cake-tax">Sales tax</Label>
            <Unit id="cake-tax" unit="%" bad={isBadPct(s.taxPct, MAX_TAX_PCT)} placeholder="0" value={s.taxPct} onChange={v => onChange({ taxPct: v })} />
          </div>
          <div>
            <Label htmlFor="cake-deposit">Deposit to book</Label>
            <Unit id="cake-deposit" unit="%" bad={isBadPct(s.depositPct, 100)} placeholder="0" value={s.depositPct} onChange={v => onChange({ depositPct: v })} />
          </div>
          <label className="col-span-2 flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={s.taxDelivery} onChange={e => onChange({ taxDelivery: e.target.checked })} />
            Tax delivery too
          </label>
          <p className="col-span-2 text-xs text-gray-500 -mt-1">Whether cakes and delivery are taxed depends on your state and city. Check with your local tax office.</p>
        </div>
      </Section>

      {result && (
        <section className="card md:hidden" aria-label="Price breakdown">
          <h2 className="font-display text-base font-semibold text-green-dark mb-3">Breakdown</h2>
          <Breakdown r={result} servings={servings} />
        </section>
      )}
    </div>
  );
}
