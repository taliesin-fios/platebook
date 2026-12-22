// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { parseNum } from './numbers';
import { toCents } from './money';

/**
 * Cake pricing: what a cake order costs to make and what to charge for it.
 *
 * Costs are entered at the level they happen, and each is counted once:
 *
 *   per batch   ingredients and batch labor (shopping, baking, cleanup),
 *               shared evenly by the cakes one batch makes
 *   per cake    supplies and packaging, and overhead
 *   per order   decorations, order labor (planning, decorating),
 *               discount, delivery, setup, tax and deposit
 *
 *   order cost     = (ingredients + batch labor) × cakes ordered ÷ batch yield
 *                  + (supplies + overhead) × cakes ordered
 *                  + decorations + order labor
 *   price per cake = order cost ÷ cakes ordered ÷ (1 − profit margin), rounded up
 *   total          = price × cakes ordered − discount + delivery + setup
 *   customer pays  = total + tax (on cakes − discount + setup, and on delivery if asked)
 *
 * An order that uses part of a batch pays for that part only.
 * The order cost is the break-even: charge that, before delivery and tax, and
 * the business makes nothing after paying the baker.
 *
 * Labor is a cost, not the profit: the margin is on top of paying yourself.
 * The margin is a share of the price (40% margin = 66.7% markup on cost).
 * It is NOT the margin on the Costs page: that one is (fee − ingredients) ÷ fee,
 * before labor, packaging and overhead, so it reads higher for the same job.
 * Delivery and setup are passed through without a margin.
 *
 * All money is integer cents; dollar inputs go through `toCents` so they round
 * the way the server will store them on an invoice.
 *
 * Typed values are read with `readNumber`, so "1,250", "$40" and "1,5" mean
 * what the baker meant ($1,250, $40 and 1.5) rather than $1, $0 and 1.
 * A blank cost is 0. A value that can't be used gives no price, not a guess.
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
  /** How much of it is used, in the same unit. */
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
/** Upper limit for the batch yield and the cakes in an order. */
export const MAX_CAKES = 10_000;

export type DeliveryMode = 'flat' | 'miles';

export interface CakePricingInput {
  /** Servings in one cake: a count, or the baker's own as typed (0 or blank = not given). */
  servings: number | string;
  /** Cakes one batch makes (a whole number, 1 or more). */
  batchYield: number | string;
  /** Cakes in this order (a whole number, 1 or more). */
  quantity: number | string;
  /** For one batch. */
  ingredients: CostLine[];
  /** For one cake. */
  supplies: CostLine[];
  /** For the whole order. */
  decorations: CostLine[];
  /** Hours for one batch. */
  batchLabor: LaborLine[];
  /** Hours for the whole order. */
  orderLabor: LaborLine[];
  hourlyRate: number | string;
  overheadMode: OverheadMode;
  overheadPerCake: number | string;
  overheadMonthly: number | string;
  cakesPerMonth: number | string;
  marginPct: number | string;
  /** Dollars off the order, taken after the price is rounded. */
  discount: number | string;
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
  /** Sales tax rate, applied to the cakes (less discount) and setup, and to delivery when `taxDelivery`. */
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
  /** The discount takes the price below cost. */
  | 'below_cost';

/** Why there is no price: something has to be fixed first. */
export type PricingError =
  /** An amount or hours field holds text that isn't a number, or a negative. */
  | 'bad_number'
  /** The margin is blank, not a number, or outside 0 to MAX_MARGIN_PCT. */
  | 'margin'
  /** The batch yield isn't a whole number from 1 to MAX_CAKES. */
  | 'batch_yield'
  /** The cakes in the order aren't a whole number from 1 to MAX_CAKES. */
  | 'quantity'
  /** Monthly overhead with no cakes a month to spread it over. */
  | 'cakes_per_month'
  /** The baker's own serving count isn't a whole number from 1 to MAX_CAKES. */
  | 'servings'
  /** Some of a package is used, but its size is blank or 0. */
  | 'package_size'
  /** The tax rate isn't from 0 to MAX_TAX_PCT. */
  | 'tax'
  /** The deposit isn't from 0 to 100%. */
  | 'deposit'
  /** The discount is more than the cakes cost the client. */
  | 'discount';

export interface CakePricingResult {
  ok: true;
  batchYield: number;
  quantity: number;
  /** One batch: ingredients and batch labor. */
  batchCostCents: number;
  // The order's share of each cost.
  ingredientsCents: number;
  suppliesCents: number;
  decorationsCents: number;
  materialsCents: number;
  laborHours: number;
  laborCents: number;
  overheadCents: number;
  overheadPerCakeCents: number;
  /** Everything the order costs to make, the baker's wage included: the break-even. */
  costCents: number;
  /** Cost of one cake, rounded up: the break-even price per cake. */
  costPerCakeCents: number;
  /** What to charge for one cake (rounded up), before discount and delivery. */
  cakePriceCents: number;
  /** Price × cakes, before discount and delivery. */
  cakesCents: number;
  discountCents: number;
  /** Cakes − discount − cost: what the business keeps after paying the baker. */
  profitCents: number;
  deliveryCents: number;
  setupCents: number;
  /** Cakes − discount + delivery + setup: the invoice total before tax. */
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
  /** Profit as a share of what the cakes sell for, 1 decimal. */
  marginPct: number;
  /** Profit as a share of cost, 1 decimal (null when cost is 0). */
  markupPct: number | null;
  warnings: PricingWarning[];
}

export type CakePricingOutcome = CakePricingResult | { ok: false; errors: PricingError[] };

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

const isBlank = (v: unknown) => v === undefined || (typeof v === 'string' && v.trim() === '');

/** True for an amount or hours field that can't be used: unreadable or negative (blank is 0). */
export function isBadAmount(v: unknown): boolean {
  return !isBlank(v) && (isUnreadable(v) || readNumber(v) < 0);
}

/** True unless the margin is a number from 0 to MAX_MARGIN_PCT. Blank is not 0: 0 means selling at cost. */
export function isBadMargin(v: unknown): boolean {
  const n = readNumber(v);
  return !(n >= 0 && n <= MAX_MARGIN_PCT);
}

/** True unless the value is a whole number of cakes from 1 to MAX_CAKES (blank is bad). */
export function isBadCount(v: unknown): boolean {
  const n = readNumber(v);
  return !(Number.isInteger(n) && n >= 1 && n <= MAX_CAKES);
}

/** True for a percentage outside 0 to `max` (blank is 0). */
export function isBadPct(v: unknown, max: number): boolean {
  return isBadAmount(v) || readNumber(v) > max;
}

/** True for a typed serving count that isn't a whole number, 1 or more (blank means use the chart). */
export function isBadServings(v: unknown): boolean {
  return typeof v === 'string' && !isBlank(v) && isBadCount(v);
}

/** True when a package's size can't be used: unreadable, or missing while some of the package is used. */
export function isBadPackageSize(pkg: PackageCost): boolean {
  return isBadAmount(pkg.size) || (amount(pkg.price) > 0 && amount(pkg.used) > 0 && amount(pkg.size) === 0);
}

/** True when cakes a month can't be used: unreadable, or no cakes to spread monthly costs over. */
export function isBadCakesPerMonth(cakes: unknown, monthly: unknown): boolean {
  return isBadAmount(cakes) || (amount(monthly) > 0 && hundredths(cakes) === 0);
}

/** A checked field's number, with blank as 0. */
const amount = (v: unknown) => (isBlank(v) ? 0 : readNumber(v));
const hundredths = (v: unknown) => Math.round(amount(v) * 100);
const dollars = (v: unknown) => toCents(amount(v));
const sumHours = (lines: LaborLine[]) => lines.reduce((s, l) => s + hundredths(l.hours), 0);

/** Half-up division of integers, for d > 0. */
const divRound = (n: number, d: number) => Math.floor(n / d + 0.5);

/**
 * What the used part of a package costs, in cents: price ÷ size × used, to
 * the nearest cent. 0 while price, size or amount used is missing. Using more
 * than the package holds (two bags' worth) counts in full.
 */
export function packageCents(pkg: PackageCost): number {
  if (isBadAmount(pkg.price) || isBadAmount(pkg.used) || isBadAmount(pkg.size) || amount(pkg.size) === 0) return 0;
  return Math.round((dollars(pkg.price) * amount(pkg.used)) / amount(pkg.size));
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

/** Margin (share of the price) and markup (share of the cost) of a price, 1 decimal. */
export function marginAndMarkup(priceCents: number, costCents: number) {
  const profit = priceCents - costCents;
  return {
    marginPct: priceCents > 0 ? pct1(profit, priceCents) : 0,
    markupPct: costCents > 0 ? pct1(profit, costCents) : null,
  };
}

function inputErrors(input: CakePricingInput): PricingError[] {
  const errors: PricingError[] = [];
  const monthly = input.overheadMode === 'monthly';
  const costLines = [...input.ingredients, ...input.supplies, ...input.decorations];
  const amounts: unknown[] = [
    ...costLines.flatMap(lineTyped),
    ...[...input.batchLabor, ...input.orderLabor].map(l => l.hours),
    input.hourlyRate,
    monthly ? input.overheadMonthly : input.overheadPerCake,
    input.discount,
    ...(input.deliveryMode === 'miles' ? [input.deliveryMiles, input.deliveryPerMile] : [input.deliveryFee]),
    input.setupFee,
  ];
  if (amounts.some(isBadAmount)) errors.push('bad_number');
  if (costLines.some(l => l.pkg && !isBadAmount(l.pkg.size) && isBadPackageSize(l.pkg))) errors.push('package_size');
  if (isBadServings(input.servings)) errors.push('servings');
  if (isBadCount(input.batchYield)) errors.push('batch_yield');
  if (isBadCount(input.quantity)) errors.push('quantity');
  if (monthly && isBadCakesPerMonth(input.cakesPerMonth, input.overheadMonthly)) errors.push('cakes_per_month');
  if (isBadMargin(input.marginPct)) errors.push('margin');
  if (isBadPct(input.taxPct, MAX_TAX_PCT)) errors.push('tax');
  if (isBadPct(input.depositPct, 100)) errors.push('deposit');
  return errors;
}

export function priceCake(input: CakePricingInput): CakePricingOutcome {
  const errors = inputErrors(input);
  if (errors.length > 0) return { ok: false, errors };

  const warnings: PricingWarning[] = [];
  const batchYield = readNumber(input.batchYield);
  const quantity = readNumber(input.quantity);

  const batchIngredientsCents = sumCents(input.ingredients);
  const ingredientsCents = divRound(batchIngredientsCents * quantity, batchYield);
  const suppliesCents = sumCents(input.supplies) * quantity;
  const decorationsCents = sumCents(input.decorations);
  const materialsCents = ingredientsCents + suppliesCents + decorationsCents;

  // Hours as whole hundredths, so 0.1 + 0.2 doesn't drift and labor rounds
  // half a cent up in integers (0.29 h × $14.50 = 420.5¢ → 421¢). The batch's
  // share is kept as a fraction over batchYield until the last step.
  const batchHundredths = sumHours(input.batchLabor);
  const hoursOverYield = batchHundredths * quantity + sumHours(input.orderLabor) * batchYield;
  const hours = hoursOverYield / batchYield / 100;
  const rateCents = dollars(input.hourlyRate);
  const laborCents = divRound(hoursOverYield * rateCents, 100 * batchYield);
  if (laborCents === 0) warnings.push('no_labor');

  let overheadPerCakeCents: number;
  if (input.overheadMode === 'monthly') {
    const cakes = hundredths(input.cakesPerMonth);
    overheadPerCakeCents = cakes > 0 ? divRound(dollars(input.overheadMonthly) * 100, cakes) : 0;
  } else {
    overheadPerCakeCents = dollars(input.overheadPerCake);
  }
  const overheadCents = overheadPerCakeCents * quantity;
  if (overheadCents === 0) warnings.push('no_overhead');

  const costCents = materialsCents + laborCents + overheadCents;

  // cost ÷ cakes ÷ (1 − m), up to the next cent, in integers: margin in hundredths of a percent.
  const keepBp = 10_000 - hundredths(input.marginPct);
  const rawPrice = Math.ceil((costCents * 10_000) / (keepBp * quantity));
  const step = input.roundTo * 100;
  const cakePriceCents = step > 0 ? Math.ceil(rawPrice / step) * step : rawPrice;
  const cakesCents = cakePriceCents * quantity;

  const discountCents = dollars(input.discount);
  if (discountCents > cakesCents) return { ok: false, errors: ['discount'] };
  const netCents = cakesCents - discountCents;
  const profitCents = netCents - costCents;
  if (profitCents < 0) warnings.push('below_cost');

  const deliveryCents = input.deliveryMode === 'miles'
    ? divRound(
      Math.round(amount(input.deliveryMiles) * (input.roundTrip ? 2 : 1) * 100) * dollars(input.deliveryPerMile),
      100,
    )
    : dollars(input.deliveryFee);
  const setupCents = dollars(input.setupFee);
  const totalCents = netCents + deliveryCents + setupCents;
  const taxCents = pctOf(netCents + setupCents + (input.taxDelivery ? deliveryCents : 0), amount(input.taxPct));
  const grandTotalCents = totalCents + taxCents;
  const depositCents = pctOf(grandTotalCents, amount(input.depositPct));
  const servings = Math.max(0, Math.floor(amount(input.servings))) || 0;

  return {
    ok: true,
    batchYield,
    quantity,
    batchCostCents: batchIngredientsCents + divRound(batchHundredths * rateCents, 100),
    ingredientsCents,
    suppliesCents,
    decorationsCents,
    materialsCents,
    laborHours: Math.round(hours * 100) / 100,
    laborCents,
    overheadCents,
    overheadPerCakeCents,
    costCents,
    costPerCakeCents: Math.ceil(costCents / quantity),
    cakePriceCents,
    cakesCents,
    discountCents,
    profitCents,
    deliveryCents,
    setupCents,
    totalCents,
    taxCents,
    grandTotalCents,
    depositCents,
    balanceCents: grandTotalCents - depositCents,
    perServingCents: servings > 0 ? divRound(cakePriceCents, servings) : null,
    costPerServingCents: servings > 0 ? Math.ceil(costCents / (quantity * servings)) : null,
    effectiveHourlyCents: hours > 0 ? Math.round((laborCents + profitCents) / hours) : null,
    ...marginAndMarkup(netCents, costCents),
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
 * With more than one cake: "Custom cake: 8 in round, serves 20 each".
 */
export function describeCake(tiers: Tier[], servings: number, quantity = 1): string {
  const serves = servings > 0 ? `, serves ${servings}${quantity > 1 ? ' each' : ''}` : '';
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

/** Invoice line items for a priced order: the cakes, then any discount, delivery and setup. */
export function invoiceLines(description: string, result: CakePricingResult) {
  const lines = [{ description, quantity: result.quantity, unit_price: result.cakePriceCents / 100 }];
  if (result.discountCents > 0) {
    lines.push({ description: 'Discount', quantity: 1, unit_price: -result.discountCents / 100 });
  }
  if (result.deliveryCents > 0) {
    lines.push({ description: 'Delivery', quantity: 1, unit_price: result.deliveryCents / 100 });
  }
  if (result.setupCents > 0) {
    lines.push({ description: 'Setup', quantity: 1, unit_price: result.setupCents / 100 });
  }
  return lines.map((l, sort_order) => ({ ...l, sort_order }));
}
