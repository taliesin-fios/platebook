// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import {
  type CakePricingInput,
  type CakePricingResult,
  type CostLine,
  type DeliveryMode,
  type LaborLine,
  type OverheadMode,
  type RoundTo,
  type ServingStyle,
  type Tier,
  FALLBACK_DEFAULTS,
  ROUND_TO_OPTIONS,
  TIER_SIZES,
  cakeServings,
  describeCake,
  isBadServings,
  readNumber,
} from './cakePricing';
import { fmtCents } from './money';

/**
 * Everything typed into the cake calculator, as typed. Shared by the
 * signed-in page (Costs → Price a cake) and the free public page, so both
 * price a cake the same way.
 */
export interface CakeCalcState {
  tiers: Tier[];
  servingStyle: ServingStyle;
  /** Blank = use the serving chart. */
  servingsOverride: string;
  /** Cakes one batch makes. */
  batchYield: string;
  /** Cakes in this order. */
  quantity: string;
  ingredients: CostLine[];
  supplies: CostLine[];
  decorations: CostLine[];
  batchLabor: LaborLine[];
  orderLabor: LaborLine[];
  hourlyRate: string;
  overheadMode: OverheadMode;
  overheadPerCake: string;
  overheadMonthly: string;
  cakesPerMonth: string;
  marginPct: string;
  roundTo: RoundTo;
  discount: string;
  deliveryMode: DeliveryMode;
  deliveryFee: string;
  deliveryMiles: string;
  deliveryPerMile: string;
  roundTrip: boolean;
  setupFee: string;
  taxPct: string;
  taxDelivery: boolean;
  depositPct: string;
}

export const STARTING_STATE: CakeCalcState = {
  tiers: [{ shape: 'round', size: 8 }],
  servingStyle: FALLBACK_DEFAULTS.serving_style,
  servingsOverride: '',
  batchYield: '1',
  quantity: '1',
  ingredients: [
    { name: 'Cake batter', amount: '' },
    { name: 'Frosting and filling', amount: '' },
  ],
  supplies: [
    { name: 'Cake board', amount: '' },
    { name: 'Box', amount: '' },
  ],
  decorations: [],
  batchLabor: [
    { name: 'Shopping', hours: '' },
    { name: 'Baking', hours: '' },
    { name: 'Cleanup and packing', hours: '' },
  ],
  orderLabor: [
    { name: 'Planning and client messages', hours: '' },
    { name: 'Filling, stacking and frosting', hours: '' },
    { name: 'Decorating', hours: '' },
  ],
  hourlyRate: String(FALLBACK_DEFAULTS.hourly_rate),
  overheadMode: FALLBACK_DEFAULTS.overhead_mode,
  overheadPerCake: '',
  overheadMonthly: '',
  cakesPerMonth: '',
  marginPct: String(FALLBACK_DEFAULTS.margin_pct),
  roundTo: FALLBACK_DEFAULTS.round_to,
  discount: '',
  deliveryMode: 'flat',
  deliveryFee: '',
  deliveryMiles: '',
  deliveryPerMile: '',
  roundTrip: true,
  setupFee: '',
  taxPct: '',
  taxDelivery: false,
  depositPct: '',
};

/** Servings from the chart, or the baker's own count when they typed one. */
export function stateServings(s: CakeCalcState): { servings: number; chartServings: number } {
  const chartServings = cakeServings(s.tiers, s.servingStyle);
  const typed = s.servingsOverride.trim() !== '' && !isBadServings(s.servingsOverride);
  return { servings: typed ? readNumber(s.servingsOverride) : chartServings, chartServings };
}

export function stateToInput(s: CakeCalcState): CakePricingInput {
  return {
    // The typed count as it is, so one that can't be used is reported, not replaced by the chart.
    servings: s.servingsOverride.trim() === '' ? stateServings(s).chartServings : s.servingsOverride,
    batchYield: s.batchYield,
    quantity: s.quantity,
    ingredients: s.ingredients,
    supplies: s.supplies,
    decorations: s.decorations,
    batchLabor: s.batchLabor,
    orderLabor: s.orderLabor,
    hourlyRate: s.hourlyRate,
    overheadMode: s.overheadMode,
    overheadPerCake: s.overheadPerCake,
    overheadMonthly: s.overheadMonthly,
    cakesPerMonth: s.cakesPerMonth,
    marginPct: s.marginPct,
    discount: s.discount,
    deliveryFee: s.deliveryFee,
    roundTo: s.roundTo,
    deliveryMode: s.deliveryMode,
    deliveryMiles: s.deliveryMiles,
    deliveryPerMile: s.deliveryPerMile,
    roundTrip: s.roundTrip,
    setupFee: s.setupFee,
    taxPct: s.taxPct,
    taxDelivery: s.taxDelivery,
    depositPct: s.depositPct,
  };
}

// ── Saved in the browser (public page) ───────────────────────────────────────

const str = (v: unknown, max = 200): string | undefined =>
  typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined;

function costLines(v: unknown): CostLine[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.slice(0, 50).flatMap((raw): CostLine[] => {
    if (!raw || typeof raw !== 'object') return [];
    const l = raw as Record<string, unknown>;
    const line: CostLine = { name: str(l.name) ?? '', amount: str(l.amount, 20) ?? '' };
    if (l.pkg && typeof l.pkg === 'object') {
      const p = l.pkg as Record<string, unknown>;
      line.pkg = { price: str(p.price, 20) ?? '', size: str(p.size, 20) ?? '', used: str(p.used, 20) ?? '' };
    }
    return [line];
  });
}

function laborLines(v: unknown): LaborLine[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.slice(0, 50).flatMap((raw): LaborLine[] => {
    if (!raw || typeof raw !== 'object') return [];
    const l = raw as Record<string, unknown>;
    return [{ name: str(l.name) ?? '', hours: str(l.hours, 20) ?? '' }];
  });
}

function tiers(v: unknown): Tier[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.slice(0, 6).flatMap((raw): Tier[] => {
    if (!raw || typeof raw !== 'object') return [];
    const t = raw as Record<string, unknown>;
    const size = TIER_SIZES.find(s => s === t.size);
    if ((t.shape !== 'round' && t.shape !== 'square') || size === undefined) return [];
    return [{ shape: t.shape, size }];
  });
  return out.length ? out : undefined;
}

/**
 * A saved calculator, read back with anything missing or malformed replaced
 * by the starting value, so an old or hand-edited copy can't break the page.
 */
export function parseSavedState(json: string | null): CakeCalcState {
  if (!json) return STARTING_STATE;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return STARTING_STATE;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return STARTING_STATE;
  const r = raw as Record<string, unknown>;
  const s = STARTING_STATE;
  const text = (k: keyof CakeCalcState) => str(r[k], 20) ?? (s[k] as string);
  const bool = (k: keyof CakeCalcState) => (typeof r[k] === 'boolean' ? (r[k] as boolean) : (s[k] as boolean));
  return {
    tiers: tiers(r.tiers) ?? s.tiers,
    servingStyle: r.servingStyle === 'party' || r.servingStyle === 'wedding' ? r.servingStyle : s.servingStyle,
    servingsOverride: text('servingsOverride'),
    batchYield: text('batchYield'),
    quantity: text('quantity'),
    ingredients: costLines(r.ingredients) ?? s.ingredients,
    supplies: costLines(r.supplies) ?? s.supplies,
    decorations: costLines(r.decorations) ?? s.decorations,
    // A copy saved before batches had one `labor` list, for the whole cake: keep its hours as order time.
    batchLabor: laborLines(r.batchLabor) ?? (Array.isArray(r.labor) ? [] : s.batchLabor),
    orderLabor: laborLines(r.orderLabor) ?? laborLines(r.labor) ?? s.orderLabor,
    hourlyRate: text('hourlyRate'),
    overheadMode: r.overheadMode === 'per_cake' || r.overheadMode === 'monthly' ? r.overheadMode : s.overheadMode,
    overheadPerCake: text('overheadPerCake'),
    overheadMonthly: text('overheadMonthly'),
    cakesPerMonth: text('cakesPerMonth'),
    marginPct: text('marginPct'),
    roundTo: typeof r.roundTo === 'number' && (ROUND_TO_OPTIONS as readonly number[]).includes(r.roundTo)
      ? (r.roundTo as RoundTo)
      : s.roundTo,
    discount: text('discount'),
    deliveryMode: r.deliveryMode === 'flat' || r.deliveryMode === 'miles' ? r.deliveryMode : s.deliveryMode,
    deliveryFee: text('deliveryFee'),
    deliveryMiles: text('deliveryMiles'),
    deliveryPerMile: text('deliveryPerMile'),
    roundTrip: bool('roundTrip'),
    setupFee: text('setupFee'),
    taxPct: text('taxPct'),
    taxDelivery: bool('taxDelivery'),
    depositPct: text('depositPct'),
  };
}

// ── Customer quote ────────────────────────────────────────────────────────────

export interface QuoteDetails {
  businessName: string;
  customerName: string;
  /** YYYY-MM-DD from a date input, or blank. */
  eventDate: string;
}

/**
 * What the customer sees: the cakes, what they cost them, the deposit. Never
 * the baker's costs, wage or margin.
 */
export function quoteLines(s: CakeCalcState, r: CakePricingResult): [string, string][] {
  const { servings } = stateServings(s);
  const cake = describeCake(s.tiers, servings, r.quantity);
  const lines: [string, string][] = [[r.quantity > 1 ? `${r.quantity} × ${cake}` : cake, fmtCents(r.cakesCents)]];
  if (r.discountCents > 0) lines.push(['Discount', fmtCents(-r.discountCents)]);
  if (r.deliveryCents > 0) lines.push(['Delivery', fmtCents(r.deliveryCents)]);
  if (r.setupCents > 0) lines.push(['Setup', fmtCents(r.setupCents)]);
  if (r.taxCents > 0) lines.push([`Sales tax (${readNumber(s.taxPct)}%)`, fmtCents(r.taxCents)]);
  lines.push(['Total', fmtCents(r.grandTotalCents)]);
  if (r.depositCents > 0) {
    lines.push([`Deposit to book (${readNumber(s.depositPct)}%)`, fmtCents(r.depositCents)]);
    lines.push(['Balance due', fmtCents(r.balanceCents)]);
  }
  return lines;
}

/** "December 31, 2026" from YYYY-MM-DD, read as a calendar date (no time zone shift). */
export function fmtQuoteDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const month = months[Number(m[2]) - 1];
  return month ? `${month} ${Number(m[3])}, ${m[1]}` : '';
}

/** The quote as plain text, to paste into a message or email. */
export function quoteText(s: CakeCalcState, r: CakePricingResult, d: QuoteDetails): string {
  const head = [
    d.businessName.trim() ? `Cake quote from ${d.businessName.trim()}` : 'Cake quote',
    d.customerName.trim() ? `For: ${d.customerName.trim()}` : '',
    fmtQuoteDate(d.eventDate) ? `Event date: ${fmtQuoteDate(d.eventDate)}` : '',
  ].filter(Boolean);
  const body = quoteLines(s, r).map(([label, amount]) => `${label}: ${amount}`);
  return [...head, '', ...body].join('\n');
}
