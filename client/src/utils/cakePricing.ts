// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { parseNum } from './numbers';
import { toCents } from './money';

/**
 * Cake pricing: what a custom cake costs to make and what to charge for it.
 *
 * The method is the one most baker guides converge on:
 *
 *   cost  = materials (ingredients + supplies + decorations)
 *         + labor (every hour, from the first client message to cleanup, × your rate)
 *         + overhead (rent, utilities, equipment, insurance … per cake)
 *   price = cost ÷ (1 − profit margin), rounded up
 *   total = price + delivery
 *
 * Labor is a cost, not the profit: the margin is on top of paying yourself.
 * The margin is a share of the price (40% margin = 66.7% markup on cost),
 * which is the figure bakers usually mean and the one P&L reports use.
 * Delivery is passed through without a margin.
 *
 * All money is integer cents; dollar inputs go through `toCents` so they round
 * the way the server will store them on an invoice.
 *
 * Typed values are read with `readNumber`, so "1,250", "$40" and "1,5" mean
 * what the baker meant ($1,250, $40 and 1.5) rather than $1, $0 and 1.
 */

export type TierShape = 'round' | 'square';
export type ServingStyle = 'party' | 'wedding';
export const TIER_SIZES = [6, 8, 10, 12, 14, 16] as const;
export type TierSize = (typeof TIER_SIZES)[number];

export interface Tier {
  shape: TierShape;
  size: TierSize;
}

/**
 * Servings per tier for a 4-inch-tall, two-layer tier, from Wilton's cake
 * serving guide: party slices are about 1½ × 2 in, wedding slices 1 × 2 in.
 */
const SERVINGS: Record<TierShape, Record<ServingStyle, Record<TierSize, number>>> = {
  round: {
    party:   { 6: 12, 8: 20, 10: 28, 12: 40, 14: 63, 16: 77 },
    wedding: { 6: 12, 8: 24, 10: 38, 12: 56, 14: 78, 16: 100 },
  },
  square: {
    party:   { 6: 12, 8: 20, 10: 30, 12: 48, 14: 63, 16: 80 },
    wedding: { 6: 18, 8: 32, 10: 50, 12: 72, 14: 98, 16: 128 },
  },
};

export function tierServings(tier: Tier, style: ServingStyle): number {
  return SERVINGS[tier.shape]?.[style]?.[tier.size] ?? 0;
}

export function cakeServings(tiers: Tier[], style: ServingStyle): number {
  return tiers.reduce((sum, t) => sum + tierServings(t, style), 0);
}

/**
 * A money line (dollars as typed).
 *
 * With `pkg`, the cost is worked out from the package instead of typed:
 * price ÷ package size × amount used, both amounts in the same unit
 * ($6 for a 5 lb bag, 1.5 lb used = $1.80). `amount` is then ignored.
 */
export interface CostLine {
  name: string;
  amount: number | string;
  pkg?: PackageCost;
}

export interface PackageCost {
  /** What the package costs, in dollars. */
  price: number | string;
  /** How much is in the package (grams, ounces, cups, eggs: any unit). */
  size: number | string;
  /** How much of it this cake uses, in the same unit. */
  used: number | string;
}

/** A labor line (hours as typed). */
export interface LaborLine {
  name: string;
  hours: number | string;
}

export type OverheadMode = 'per_cake' | 'monthly';
/** Round the cake price up to the next whole $1, $5 or $10; 0 = to the cent. */
export type RoundTo = 0 | 1 | 5 | 10;
export const ROUND_TO_OPTIONS: readonly RoundTo[] = [0, 1, 5, 10];

export const MAX_MARGIN_PCT = 90;
export const MAX_TAX_PCT = 30;

export type DeliveryMode = 'flat' | 'miles';

export interface CakePricingInput {
  servings: number;
  ingredients: CostLine[];
  supplies: CostLine[];
  decorations: CostLine[];
  labor: LaborLine[];
  hourlyRate: number | string;
  overheadMode: OverheadMode;
  overheadPerCake: number | string;
  overheadMonthly: number | string;
  cakesPerMonth: number | string;
  marginPct: number | string;
  deliveryFee: number | string;
  roundTo: RoundTo;
  /** Flat delivery fee (default) or miles × a rate per mile. */
  deliveryMode?: DeliveryMode;
  deliveryMiles?: number | string;
  deliveryPerMile?: number | string;
  /** Charge the miles both ways (there and back). */
  roundTrip?: boolean;
  /** Setup at the venue (stacking, placing, flowers): passed through like delivery. */
  setupFee?: number | string;
  /** Sales tax rate, applied to the cake and setup, and to delivery when `taxDelivery`. */
  taxPct?: number | string;
  taxDelivery?: boolean;
  /** Deposit asked up front, as a share of the total with tax. */
  depositPct?: number | string;
}

export type PricingWarning =
  /** No hours or no hourly rate: the price doesn't pay the baker. */
  | 'no_labor'
  /** No overhead entered. */
  | 'no_overhead'
  /** Margin was above the cap and was lowered to it. */
  | 'margin_capped'
  /** Tax rate was above the cap and was lowered to it. */
  | 'tax_capped'
  /** Something typed in a number field isn't a number, so it counts as 0. */
  | 'unreadable';

export interface CakePricingResult {
  ingredientsCents: number;
  suppliesCents: number;
  decorationsCents: number;
  materialsCents: number;
  laborHours: number;
  laborCents: number;
  overheadCents: number;
  /** Everything it costs to make, the baker's wage included. */
  costCents: number;
  /** What to charge for the cake itself (rounded up), before delivery. */
  cakePriceCents: number;
  /** Cake price − cost: what the business keeps after paying the baker. */
  profitCents: number;
  deliveryCents: number;
  setupCents: number;
  /** Cake price + delivery + setup: the invoice total before tax. */
  totalCents: number;
  taxCents: number;
  /** Total + tax: what the customer pays. */
  grandTotalCents: number;
  /** Deposit due up front (0 with no deposit). */
  depositCents: number;
  /** Grand total − deposit: due before pickup or delivery. */
  balanceCents: number;
  /** Cake price per serving, or null with no servings. */
  perServingCents: number | null;
  /** Cost per serving: the least a serving can sell for without a loss. */
  costPerServingCents: number | null;
  /** (labor + profit) ÷ hours: what the baker really earns an hour, or null with no hours. */
  effectiveHourlyCents: number | null;
  /** Profit as a share of the cake price, 1 decimal. */
  marginPct: number;
  /** Profit as a share of cost, 1 decimal (null when cost is 0). */
  markupPct: number | null;
  warnings: PricingWarning[];
}

/**
 * A number as a baker types it, or NaN when it isn't one.
 *
 * - Spaces around it, a leading "$" and a trailing "%" are ignored: " $40 " is 40.
 * - Commas or spaces between groups of three digits are thousands separators:
 *   "1,250" and "1 250" are 1250, "12,500.50" is 12500.5. The first group
 *   doesn't start with 0, so "0,500" isn't read as 500.
 * - A single comma with one or two digits after it, and no dot, is a
 *   decimal comma: "1,5" is 1.5 and "12,50" is 12.5.
 * - Anything else ("1.250,50", "1,2345", "0,500", "1 5", "12abc", "1e3") is NaN, so the page
 *   can say it can't read it instead of quietly using part of it.
 *
 * Numbers (saved defaults) pass through as they are.
 */
export function readNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return Number.NaN;
  let s = v.trim().replace(/^([+-]?)\$\s*/, '$1').replace(/\s*%$/, '');
  if (/^[+-]?[1-9]\d{0,2}([, ]\d{3})+(\.\d*)?$/.test(s) && !(s.includes(',') && s.includes(' '))) {
    s = s.replace(/[, ]/g, '');
  }
  else if (/^[+-]?\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s) ? parseNum(s) : Number.NaN;
}

/** True when a field holds text that `readNumber` can't read (blank is fine). */
export function isUnreadable(v: unknown): boolean {
  if (typeof v === 'string' && v.trim() === '') return false;
  return !Number.isFinite(readNumber(v));
}

/** A non-negative dollar amount in cents (blank, negative or junk = 0). */
function dollars(v: unknown): number {
  const n = readNumber(v);
  return Number.isFinite(n) ? Math.max(0, toCents(n)) : 0;
}

/** A non-negative number (blank, negative or junk = 0). */
function nonNeg(v: unknown): number {
  const n = readNumber(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Half-up division of integers, for d > 0. */
const divRound = (n: number, d: number) => Math.floor(n / d + 0.5);

/**
 * What the used part of a package costs, in cents: price ÷ size × used, to
 * the nearest cent. 0 with no price, size or amount used. Using more than
 * the package holds (two bags' worth) counts in full.
 */
export function packageCents(pkg: PackageCost): number {
  const price = dollars(pkg.price);
  const size = nonNeg(pkg.size);
  const used = nonNeg(pkg.used);
  if (price === 0 || size === 0 || used === 0) return 0;
  return Math.round((price * used) / size);
}

export function lineCents(l: CostLine): number {
  return l.pkg ? packageCents(l.pkg) : dollars(l.amount);
}

const sumCents = (lines: CostLine[]) => lines.reduce((s, l) => s + lineCents(l), 0);

/** The typed values of a line that count toward its cost. */
const lineTyped = (l: CostLine): unknown[] => (l.pkg ? [l.pkg.price, l.pkg.size, l.pkg.used] : [l.amount]);

/**
 * A percentage of an amount in cents, half-up. The percentage is kept to
 * 0.0001 (the invoice's NUMERIC(7,4)), so 8.875% tax matches the invoice.
 */
const pctOf = (cents: number, pct: number) => divRound(cents * Math.round(pct * 10_000), 1_000_000);

const pct1 = (num: number, den: number) => Math.round((num / den) * 1000) / 10;

export function priceCake(input: CakePricingInput): CakePricingResult {
  const warnings: PricingWarning[] = [];

  const ingredientsCents = sumCents(input.ingredients);
  const suppliesCents = sumCents(input.supplies);
  const decorationsCents = sumCents(input.decorations);
  const materialsCents = ingredientsCents + suppliesCents + decorationsCents;

  // Hours as whole hundredths, so 0.1 + 0.2 doesn't drift and labor rounds
  // half a cent up in integers (0.29 h × $14.50 = 420.5¢ → 421¢).
  const laborHundredths = input.labor.reduce((s, l) => s + Math.round(nonNeg(l.hours) * 100), 0);
  const laborHours = laborHundredths / 100;
  const rateCents = dollars(input.hourlyRate);
  const laborCents = divRound(laborHundredths * rateCents, 100);
  if (laborCents === 0) warnings.push('no_labor');

  let overheadCents: number;
  if (input.overheadMode === 'monthly') {
    const cakes = Math.floor(nonNeg(input.cakesPerMonth));
    overheadCents = cakes > 0 ? divRound(dollars(input.overheadMonthly), cakes) : 0;
  } else {
    overheadCents = dollars(input.overheadPerCake);
  }
  if (overheadCents === 0) warnings.push('no_overhead');

  const costCents = materialsCents + laborCents + overheadCents;

  const miles = input.deliveryMode === 'miles';
  const typed: unknown[] = [
    ...input.ingredients.flatMap(lineTyped),
    ...input.supplies.flatMap(lineTyped),
    ...input.decorations.flatMap(lineTyped),
    ...input.labor.map(l => l.hours),
    input.hourlyRate,
    input.overheadMode === 'monthly' ? input.overheadMonthly : input.overheadPerCake,
    ...(input.overheadMode === 'monthly' ? [input.cakesPerMonth] : []),
    input.marginPct,
    ...(miles ? [input.deliveryMiles, input.deliveryPerMile] : [input.deliveryFee]),
    input.setupFee,
    input.taxPct,
    input.depositPct,
  ];
  if (typed.some(v => v !== undefined && isUnreadable(v))) warnings.push('unreadable');

  let margin = nonNeg(input.marginPct);
  if (margin > MAX_MARGIN_PCT) {
    margin = MAX_MARGIN_PCT;
    warnings.push('margin_capped');
  }

  // cost ÷ (1 − m), up to the next cent, in integers: margin in hundredths of a percent.
  const keepBp = 10_000 - Math.round(margin * 100);
  const rawPrice = Math.ceil((costCents * 10_000) / keepBp);
  const step = input.roundTo * 100;
  const cakePriceCents = step > 0 ? Math.ceil(rawPrice / step) * step : rawPrice;

  const profitCents = cakePriceCents - costCents;
  const deliveryCents = miles
    ? divRound(
      Math.round(nonNeg(input.deliveryMiles) * (input.roundTrip ? 2 : 1) * 100) * dollars(input.deliveryPerMile),
      100,
    )
    : dollars(input.deliveryFee);
  const setupCents = dollars(input.setupFee);
  const totalCents = cakePriceCents + deliveryCents + setupCents;

  let taxPct = nonNeg(input.taxPct);
  if (taxPct > MAX_TAX_PCT) {
    taxPct = MAX_TAX_PCT;
    warnings.push('tax_capped');
  }
  const taxable = cakePriceCents + setupCents + (input.taxDelivery ? deliveryCents : 0);
  const taxCents = pctOf(taxable, taxPct);
  const grandTotalCents = totalCents + taxCents;
  const depositCents = pctOf(grandTotalCents, Math.min(nonNeg(input.depositPct), 100));
  const servings = Math.floor(nonNeg(input.servings));

  return {
    ingredientsCents,
    suppliesCents,
    decorationsCents,
    materialsCents,
    laborHours,
    laborCents,
    overheadCents,
    costCents,
    cakePriceCents,
    profitCents,
    deliveryCents,
    setupCents,
    totalCents,
    taxCents,
    grandTotalCents,
    depositCents,
    balanceCents: grandTotalCents - depositCents,
    perServingCents: servings > 0 ? divRound(cakePriceCents, servings) : null,
    costPerServingCents: servings > 0 ? Math.ceil(costCents / servings) : null,
    effectiveHourlyCents: laborHours > 0 ? Math.round((laborCents + profitCents) / laborHours) : null,
    marginPct: cakePriceCents > 0 ? pct1(profitCents, cakePriceCents) : 0,
    markupPct: costCents > 0 ? pct1(profitCents, costCents) : null,
    warnings,
  };
}

/** The markup on cost that a margin on price works out to (40 → 66.7). */
export function marginToMarkup(marginPct: number): number | null {
  if (!Number.isFinite(marginPct) || marginPct < 0 || marginPct >= 100) return null;
  return Math.round((marginPct / (100 - marginPct)) * 1000) / 10;
}

/**
 * An invoice line for the cake: "Custom cake: 8 in round, serves 20",
 * "Custom cake: 3 tiers (6, 8 and 10 in round), serves 60".
 */
export function describeCake(tiers: Tier[], servings: number): string {
  const serves = servings > 0 ? `, serves ${servings}` : '';
  if (tiers.length === 0) return `Custom cake${serves}`;
  if (tiers.length === 1) return `Custom cake: ${tiers[0].size} in ${tiers[0].shape}${serves}`;
  const sameShape = tiers.every(t => t.shape === tiers[0].shape);
  // Smallest first, the way bakers say it ("6, 8 and 10 inch").
  const parts = [...tiers].sort((a, b) => a.size - b.size).map(t => (sameShape ? `${t.size}` : `${t.size} in ${t.shape}`));
  const list = `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  const tail = sameShape ? ` in ${tiers[0].shape}` : '';
  return `Custom cake: ${tiers.length} tiers (${list}${tail})${serves}`;
}

/**
 * The account's saved calculator defaults, as stored in `settings.cake_pricing`
 * (server-rs/src/routes/settings.rs validates the same keys and ranges).
 */
export interface CakePricingDefaults {
  hourly_rate?: number;
  margin_pct?: number;
  serving_style?: ServingStyle;
  round_to?: RoundTo;
  overhead_mode?: OverheadMode;
  overhead_per_cake?: number;
  overhead_monthly?: number;
  cakes_per_month?: number;
}

/** Starting values when an account has saved none. */
export const FALLBACK_DEFAULTS: Required<CakePricingDefaults> = {
  hourly_rate: 25,
  margin_pct: 30,
  serving_style: 'party',
  round_to: 5,
  overhead_mode: 'per_cake',
  overhead_per_cake: 0,
  overhead_monthly: 0,
  cakes_per_month: 0,
};

/** Saved defaults over the fallbacks, ignoring anything malformed. */
export function resolveDefaults(saved: unknown): Required<CakePricingDefaults> {
  const out = { ...FALLBACK_DEFAULTS };
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return out;
  const s = saved as Record<string, unknown>;
  const num = (k: keyof CakePricingDefaults, max: number) => {
    const v = s[k];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
  };
  out.hourly_rate = num('hourly_rate', 1000) ?? out.hourly_rate;
  out.margin_pct = num('margin_pct', MAX_MARGIN_PCT) ?? out.margin_pct;
  out.overhead_per_cake = num('overhead_per_cake', 10_000) ?? out.overhead_per_cake;
  out.overhead_monthly = num('overhead_monthly', 1_000_000) ?? out.overhead_monthly;
  out.cakes_per_month = num('cakes_per_month', 10_000) ?? out.cakes_per_month;
  if (s.serving_style === 'party' || s.serving_style === 'wedding') out.serving_style = s.serving_style;
  if (s.overhead_mode === 'per_cake' || s.overhead_mode === 'monthly') out.overhead_mode = s.overhead_mode;
  if (typeof s.round_to === 'number' && (ROUND_TO_OPTIONS as readonly number[]).includes(s.round_to)) {
    out.round_to = s.round_to as RoundTo;
  }
  return out;
}

/** Invoice line items for a priced cake: the cake, then delivery and setup if any. */
export function invoiceLines(description: string, result: CakePricingResult) {
  const lines = [{ description, quantity: 1, unit_price: result.cakePriceCents / 100, sort_order: 0 }];
  if (result.deliveryCents > 0) {
    lines.push({ description: 'Delivery', quantity: 1, unit_price: result.deliveryCents / 100, sort_order: lines.length });
  }
  if (result.setupCents > 0) {
    lines.push({ description: 'Setup', quantity: 1, unit_price: result.setupCents / 100, sort_order: lines.length });
  }
  return lines;
}
