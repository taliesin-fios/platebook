// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import CakeCalculatorForm, { PriceSummary } from '../components/CakeCalculatorForm';
import { useAppSettings } from '../App';
import { apiCall, errorMessage } from '../hooks/useApi';
import { fmtCents } from '../utils/money';
import type { Invoice } from '../types';
import {
  type CakePricingDefaults,
  MAX_MARGIN_PCT,
  describeCake,
  invoiceLines,
  isBadAmount,
  isBadCakesPerMonth,
  isBadMargin,
  priceCake,
  readNumber,
  resolveDefaults,
} from '../utils/cakePricing';
import { type CakeCalcState, STARTING_STATE, stateServings, stateToInput } from '../utils/cakeCalculatorState';

/** Fields the account's saved defaults fill in (`settings.cake_pricing`). */
type DefaultField = 'hourlyRate' | 'marginPct' | 'overheadPerCake' | 'overheadMonthly' | 'cakesPerMonth'
  | 'servingStyle' | 'overheadMode' | 'roundTo';


/** The most an invoice's materials cost can be (MAX_MATERIALS_COST in server-rs/src/routes/invoices.rs). */
const MAX_MATERIALS_COST = 1_000_000;
export default function CakePricing() {
  const navigate = useNavigate();
  const { show } = useToast();
  const appSettings = useAppSettings();

  const [state, setState] = useState<CakeCalcState>(STARTING_STATE);
  const [busy, setBusy] = useState<'save' | 'invoice' | null>(null);

  // The page starts from built-in rates; once settings load, the account's
  // saved defaults replace them, except in any field the chef already changed.
  const touched = useRef(new Set<string>());
  const onChange = (patch: Partial<CakeCalcState>) => {
    Object.keys(patch).forEach(k => touched.current.add(k));
    setState(s => ({ ...s, ...patch }));
  };
  const appliedDefaults = useRef(false);
  const settingsLoaded = appSettings.account_id !== undefined;
  useEffect(() => {
    if (appliedDefaults.current || !settingsLoaded) return;
    appliedDefaults.current = true;
    const d = resolveDefaults(appSettings.cake_pricing);
    const amount = (v: number) => (v > 0 ? String(v) : '');
    const fromDefaults: Pick<CakeCalcState, DefaultField> = {
      hourlyRate: String(d.hourly_rate),
      marginPct: String(d.margin_pct),
      overheadPerCake: amount(d.overhead_per_cake),
      overheadMonthly: amount(d.overhead_monthly),
      cakesPerMonth: amount(d.cakes_per_month),
      servingStyle: d.serving_style,
      overheadMode: d.overhead_mode,
      roundTo: d.round_to,
    };
    const free = Object.fromEntries(
      Object.entries(fromDefaults).filter(([k]) => !touched.current.has(k)),
    ) as Partial<CakeCalcState>;
    setState(s => ({ ...s, ...free }));
  }, [settingsLoaded, appSettings.cake_pricing]);

  const outcome = useMemo(() => priceCake(stateToInput(state)), [state]);
  const { servings } = stateServings(state);

  const saveDefaults = async () => {
    // Only the fields saved here matter: a half-typed ingredient doesn't stop it.
    const badOverhead = state.overheadMode === 'monthly'
      ? isBadAmount(state.overheadMonthly) || isBadCakesPerMonth(state.cakesPerMonth, state.overheadMonthly)
      : isBadAmount(state.overheadPerCake);
    if (isBadAmount(state.hourlyRate) || isBadMargin(state.marginPct) || badOverhead) {
      show('Fix your hourly rate, overhead or margin first', 'error');
      return;
    }
    // Within the ranges the server accepts (routes/settings.rs).
    const num = (v: string, max: number) => {
      const n = readNumber(v);
      return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : undefined;
    };
    const body: CakePricingDefaults = {
      hourly_rate: num(state.hourlyRate, 1000),
      margin_pct: num(state.marginPct, MAX_MARGIN_PCT),
      serving_style: state.servingStyle,
      round_to: state.roundTo,
      overhead_mode: state.overheadMode,
      overhead_per_cake: num(state.overheadPerCake, 10_000),
      overhead_monthly: num(state.overheadMonthly, 1_000_000),
      cakes_per_month: num(state.cakesPerMonth, 10_000),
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
    if (!outcome.ok) return;
    const r = outcome;
    // An invoice taxes every line, so the rate carries over only when
    // delivery is taxed too (or there is none); otherwise it's left to set there.
    const taxRate = readNumber(state.taxPct);
    const taxAll = r.taxCents > 0 && (state.taxDelivery || r.deliveryCents === 0);
    // The server refuses a materials cost above its limit, which would stop the whole draft.
    const tooMuchMaterials = r.materialsCents > MAX_MATERIALS_COST * 100;
    const notes = [
      `Priced with the cake calculator: ${r.quantity > 1 ? `${r.quantity} cakes, ` : ''}cost ${fmtCents(r.costCents)}`,
      `(materials ${fmtCents(r.materialsCents)}, ${r.laborHours} h of your time ${fmtCents(r.laborCents)},`,
      `overhead ${fmtCents(r.overheadCents)}), profit ${fmtCents(r.profitCents)} at a ${r.marginPct}% margin${r.discountCents > 0 ? ' after the discount' : ''}.`,
      r.taxCents > 0 && !taxAll ? `Sales tax ${taxRate}% on the cake and setup only (${fmtCents(r.taxCents)}): not added here.` : '',
      r.depositCents > 0 ? `Deposit to ask: ${fmtCents(r.depositCents)}.` : '',
      tooMuchMaterials ? `Materials over ${fmtCents(MAX_MATERIALS_COST * 100)} can't be recorded for Profit & Loss.` : '',
    ].filter(Boolean).join(' ');
    setBusy('invoice');
    try {
      const inv = await apiCall<Invoice>('/api/invoices', 'POST', {
        status: 'draft',
        line_items: invoiceLines(describeCake(state.tiers, servings, r.quantity), r),
        ...(taxAll ? { tax_rate: taxRate } : {}),
        internal_notes: notes,
        // Profit & Loss subtracts this once the invoice is paid.
        ...(tooMuchMaterials ? {} : { materials_cost: r.materialsCents / 100 }),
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
        <PriceSummary
          state={state}
          outcome={outcome}
          actions={<>
            <button
              type="button"
              className="w-full py-3 bg-navy text-white rounded-xl font-semibold disabled:opacity-60"
              disabled={busy !== null || !outcome.ok || outcome.cakePriceCents <= 0}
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
          </>}
        />
        <CakeCalculatorForm state={state} onChange={onChange} outcome={outcome}
          marginNote="The Costs page counts only ingredients, so its margin reads higher." />
      </div>
    </div>
  );
}
