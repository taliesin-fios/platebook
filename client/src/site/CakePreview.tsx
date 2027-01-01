// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { type CakeCalcState, STARTING_STATE, stateServings, stateToInput } from '../utils/cakeCalculatorState';
import { saveCake, wouldReplaceSavedCake } from '../utils/cakeCalculatorStorage';
import { MAX_MARGIN_PCT, type Tier, TIER_SIZES, isBadAmount, isBadMargin, priceCake } from '../utils/cakePricing';
import { fmtCents } from '../utils/money';

/**
 * The cake calculator on the home page: the full calculator's own state and
 * math (`cakeCalculatorState`, `cakePricing`) behind seven fields, filled in
 * with an example. Nothing is sent to the server. Opening the full calculator
 * takes the numbers along, but never replaces a cake saved there without asking.
 */
const MAX_TIERS = 3;

const EXAMPLE: CakeCalcState = {
  ...STARTING_STATE,
  tiers: [{ shape: 'round', size: 8 }, { shape: 'round', size: 6 }],
  ingredients: [{ name: 'Ingredients', amount: '14' }],
  supplies: [{ name: 'Box and board', amount: '3.15' }],
  batchLabor: [],
  orderLabor: [{ name: 'Your time', hours: '5' }],
  overheadPerCake: '20',
};

/** What was last typed here, so it's still there after Back from another page. */
let lastCake = EXAMPLE;

/** One more tier: the next size up, underneath. */
function addTier(tiers: Tier[]): Tier[] {
  const bigger = TIER_SIZES.find(size => size > tiers[0].size);
  return bigger && tiers.length < MAX_TIERS ? [{ shape: 'round', size: bigger }, ...tiers] : tiers;
}

interface FieldProps {
  id: string;
  label: string;
  value: string | number;
  before?: string;
  after?: string;
  bad: boolean;
  onChange: (value: string) => void;
}

function Field({ id, label, value, before, after, bad, onChange }: FieldProps) {
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <div className={`site-field${bad ? ' is-bad' : ''}`}>
        {before && <span aria-hidden="true">{before}</span>}
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          maxLength={20}
          value={value}
          aria-invalid={bad || undefined}
          aria-describedby={bad ? 'cake-problem' : undefined}
          onChange={e => onChange(e.target.value)}
        />
        {after && <span aria-hidden="true">{after}</span>}
      </div>
    </div>
  );
}

export default function CakePreview() {
  const [cake, setCake] = useState(lastCake);
  const outcome = useMemo(() => priceCake(stateToInput(cake)), [cake]);
  const change = (patch: Partial<CakeCalcState>) => {
    const next = { ...cake, ...patch };
    lastCake = next;
    setCake(next);
  };

  const ingredients = cake.ingredients[0].amount;
  const supplies = cake.supplies[0].amount;
  const hours = cake.orderLabor[0].hours;

  // The link opens the full calculator either way; saying no keeps the cake saved there.
  const handOver = () => {
    if (!wouldReplaceSavedCake(cake)) saveCake(cake);
    // The example, untouched, isn't worth a question: their own cake stays.
    else if (cake !== EXAMPLE && window.confirm('You already have a cake saved in the full calculator. Replace it with these numbers?')) {
      saveCake(cake);
    }
  };

  const sizes = [...cake.tiers].reverse().map(t => t.size);
  return (
    <div className="site-calc">
      <form onSubmit={e => e.preventDefault()} aria-label="Cake price calculator">
        <div className="site-tiers">
          <div>
            <b>{cake.tiers.length === 1 ? '1 tier' : `${cake.tiers.length} tiers`}</b>
            <span>Round, {sizes.join(' + ')} in</span>
          </div>
          <div className="site-step">
            <button type="button" aria-label="Remove a tier" disabled={cake.tiers.length === 1}
              onClick={() => change({ tiers: cake.tiers.slice(1) })}>−</button>
            <button type="button" aria-label="Add a tier" disabled={cake.tiers.length === MAX_TIERS}
              onClick={() => change({ tiers: addTier(cake.tiers) })}>+</button>
          </div>
        </div>
        <div className="site-fields">
          <Field id="site-ingredients" label="Ingredients" before="$" value={ingredients} bad={isBadAmount(ingredients)}
            onChange={amount => change({ ingredients: [{ ...cake.ingredients[0], amount }] })} />
          <Field id="site-supplies" label="Box and board" before="$" value={supplies} bad={isBadAmount(supplies)}
            onChange={amount => change({ supplies: [{ ...cake.supplies[0], amount }] })} />
          <Field id="site-hours" label="Your hours" after="h" value={hours} bad={isBadAmount(hours)}
            onChange={h => change({ orderLabor: [{ ...cake.orderLabor[0], hours: h }] })} />
          <Field id="site-rate" label="Hourly rate" before="$" value={cake.hourlyRate} bad={isBadAmount(cake.hourlyRate)}
            onChange={hourlyRate => change({ hourlyRate })} />
          <Field id="site-overhead" label="Overhead" before="$" value={cake.overheadPerCake} bad={isBadAmount(cake.overheadPerCake)}
            onChange={overheadPerCake => change({ overheadPerCake })} />
          <Field id="site-margin" label="Profit margin" after="%" value={cake.marginPct} bad={isBadMargin(cake.marginPct)}
            onChange={marginPct => change({ marginPct })} />
        </div>
      </form>
      <div>
        <div className="site-price" role="status" aria-label="Suggested price">
          {outcome.ok ? (
            <>
              <span>Suggested price</span>
              <strong data-testid="site-cake-price">{fmtCents(outcome.cakePriceCents)}</strong>
              <dl>
                <div><dt>A serving</dt><dd>{outcome.perServingCents === null ? '–' : fmtCents(outcome.perServingCents)}</dd></div>
                <div><dt>Serves</dt><dd>{stateServings(cake).servings}</dd></div>
                <div><dt>Cost to make</dt><dd>{fmtCents(outcome.costPerCakeCents)}</dd></div>
                <div><dt>Profit</dt><dd>{fmtCents(outcome.profitCents)}</dd></div>
              </dl>
            </>
          ) : (
            <p id="cake-problem">
              {outcome.errors.includes('margin')
                ? `Enter a profit margin from 0 to ${MAX_MARGIN_PCT}%.`
                : 'One of those isn’t a number I can read. Type it like 14 or 14.50.'}
            </p>
          )}
        </div>
        <p className="site-note">
          <Link to="/cake-price-calculator" onClick={handOver}>Open the full calculator</Link>{' '}
          for batches, delivery, tax, a deposit and a customer quote. No account needed.
        </p>
      </div>
    </div>
  );
}
