// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Event quotes: what a dinner party or event costs the chef and what to
//! charge for it. The routes are in `routes/quotes.rs`; this module is the
//! pricing itself, with no database, so it can be tested on its own.
//!
//! It prices the way the cake calculator does (`client/src/utils/cakePricing.ts`):
//!
//! ```text
//!   food           = Σ courses' food cost per guest × guests
//!   labour         = hours × hourly rate
//!   cost           = food + labour                      (the break-even)
//!   price per guest = cost ÷ guests ÷ (1 − margin), rounded up to the cent,
//!                    then up to the next $1 / $5 / $10 if asked
//!                    (or the chef's own price per guest, when set)
//!   menu           = price per guest × guests
//!   service fee    = menu × service fee %
//!   extras, travel = passed through at what they cost (no margin), like the
//!                    cake calculator's delivery and setup
//!   subtotal       = menu + service fee + extras + travel
//!   tax            = subtotal × tax %                   (every line, as an invoice taxes)
//!   total          = subtotal + tax
//!   deposit        = total × deposit %, or a fixed amount (at most the total)
//! ```
//!
//! Labour is a cost, not the profit: the margin is on top of paying the chef.
//! The margin is a share of the menu price (30% margin = 42.9% markup on
//! cost), and profit is menu − cost: the service fee is shown on its own.
//!
//! Every amount is integer cents, with the rounding the invoice uses
//! (`money.rs`), and the totals are worked out from the same line amounts
//! the invoice draft gets ([`invoice_lines`]), so a quote's total and its
//! invoice's total are always the same.
//!
//! Recipes linked to a course only name the dishes on the quote: recipes
//! have no ingredient prices, so food cost per guest is typed per course.

use rust_decimal::{Decimal, RoundingStrategy};
use serde::Serialize;
use serde_json::{Map, Value};
use ts_rs::TS;

use crate::error::AppError;
use crate::money;
use crate::routes::costs::pct;
use crate::serde_util::json_decimal;

pub const MAX_GUESTS: i64 = 10_000;
pub const MAX_COURSES: usize = 30;
pub const MAX_RECIPES_PER_COURSE: usize = 30;
pub const MAX_EXTRAS: usize = 30;
pub const MAX_NAME_LEN: usize = 200;
pub const MAX_MESSAGE_LEN: usize = 4_000;
pub const MAX_MARGIN_PCT: i64 = 90;
pub const MAX_SERVICE_FEE_PCT: i64 = 50;
pub const MAX_TAX_PCT: i64 = 30;
/// Largest total a quote may come to, in dollars (well inside an invoice's NUMERIC(12,2)).
pub const MAX_TOTAL: i64 = 100_000_000;
pub const ROUND_TO_OPTIONS: [i64; 4] = [0, 1, 5, 10];

/// How the deposit is asked: a share of the total, or a fixed amount.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum QuoteDepositMode {
    Percent,
    Amount,
}

/// One course of the menu.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct QuoteCourse {
    pub name: String,
    /// The chef's recipes served in this course (named on the quote).
    #[ts(type = "number[]")]
    pub recipe_ids: Vec<i64>,
    /// What this course's food costs the chef for one guest, in dollars.
    #[ts(type = "number")]
    pub food_cost_per_guest: Decimal,
}

/// A cost passed through to the client at what it costs: rentals, extra
/// staff, a venue fee.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct QuoteExtra {
    pub description: String,
    /// In dollars.
    #[ts(type = "number")]
    pub amount: Decimal,
}

/// The pricing inputs of a quote, as stored in `event_quotes.inputs` and
/// sent by the client. Money is dollars; percentages are percent (18 = 18%).
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct QuoteInputs {
    #[ts(type = "number")]
    pub guests: i64,
    pub courses: Vec<QuoteCourse>,
    #[ts(type = "number")]
    pub labour_hours: Decimal,
    #[ts(type = "number")]
    pub hourly_rate: Decimal,
    pub extras: Vec<QuoteExtra>,
    /// Miles charged for travel (both ways if the chef charges both ways).
    #[ts(type = "number")]
    pub travel_miles: Decimal,
    /// Dollars a mile.
    #[ts(type = "number")]
    pub travel_rate: Decimal,
    /// Target profit margin, a share of the menu price.
    #[ts(type = "number")]
    pub margin_pct: Decimal,
    /// The chef's own price per guest, in dollars, in place of the margin's.
    #[ts(type = "number | null")]
    pub price_per_guest: Option<Decimal>,
    /// Round the margin's price per guest up to the next whole $1, $5 or $10 (0 = to the cent).
    #[ts(type = "0 | 1 | 5 | 10")]
    pub round_to: i64,
    /// Service fee / gratuity, a share of the menu price.
    #[ts(type = "number")]
    pub service_fee_pct: Decimal,
    #[ts(type = "number")]
    pub tax_pct: Decimal,
    pub deposit_mode: QuoteDepositMode,
    /// Percent of the total, or dollars, by `deposit_mode`.
    #[ts(type = "number")]
    pub deposit_value: Decimal,
}

/// Something worth a second look; the quote can still be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum QuoteWarning {
    /// No hours or no hourly rate: the price doesn't pay the chef.
    NoLabour,
    /// No food cost on any course.
    NoFoodCost,
    /// The chef's own price per guest is below what it costs.
    BelowCost,
}

/// A priced quote. Every amount is in cents.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct QuotePricing {
    #[ts(type = "number")]
    pub guests: i64,
    #[ts(type = "number")]
    pub food_per_guest_cents: i64,
    #[ts(type = "number")]
    pub food_cents: i64,
    #[ts(type = "number")]
    pub labour_cents: i64,
    /// Food + labour: the break-even for the menu.
    #[ts(type = "number")]
    pub cost_cents: i64,
    /// Cost ÷ guests, rounded up: the least a guest can be charged without a loss.
    #[ts(type = "number")]
    pub cost_per_guest_cents: i64,
    /// What the target margin asks per guest (after rounding up).
    #[ts(type = "number")]
    pub suggested_per_guest_cents: i64,
    /// What the quote charges per guest: the chef's own price, else the suggestion.
    #[ts(type = "number")]
    pub per_guest_cents: i64,
    /// True when the chef set their own price per guest.
    pub custom_price: bool,
    /// Per guest × guests.
    #[ts(type = "number")]
    pub menu_cents: i64,
    /// Menu − cost: what the business keeps after paying the chef.
    #[ts(type = "number")]
    pub profit_cents: i64,
    /// Profit as a share of the menu, 1 decimal.
    #[ts(type = "number")]
    pub margin_pct: Decimal,
    /// Profit as a share of cost, 1 decimal (null when cost is 0).
    #[ts(type = "number | null")]
    pub markup_pct: Option<Decimal>,
    #[ts(type = "number")]
    pub service_fee_cents: i64,
    /// The extras lines, passed through at cost.
    #[ts(type = "number")]
    pub extras_cents: i64,
    #[ts(type = "number")]
    pub travel_cents: i64,
    #[ts(type = "number")]
    pub subtotal_cents: i64,
    #[ts(type = "number")]
    pub tax_cents: i64,
    /// What the client pays.
    #[ts(type = "number")]
    pub total_cents: i64,
    /// Total ÷ guests, to the nearest cent.
    #[ts(type = "number")]
    pub total_per_guest_cents: i64,
    #[ts(type = "number")]
    pub deposit_cents: i64,
    /// Total − deposit.
    #[ts(type = "number")]
    pub balance_cents: i64,
    /// Food + extras: what an invoice made from this quote records as its
    /// materials cost, for Profit & Loss.
    #[ts(type = "number")]
    pub materials_cents: i64,
    /// (labour + profit) ÷ hours: what the chef really earns an hour, or null with no hours.
    #[ts(type = "number | null")]
    pub effective_hourly_cents: Option<i64>,
    pub warnings: Vec<QuoteWarning>,
}

// ── Reading the inputs ────────────────────────────────────────────────────────

fn invalid(msg: String) -> AppError {
    AppError::validation(msg)
}

/// A non-negative number from 0 to `max`, rounded to `dp` places. Absent,
/// `null` and blank text are 0.
fn amount(
    obj: &Map<String, Value>,
    key: &str,
    field: &str,
    max: i64,
    dp: u32,
) -> Result<Decimal, AppError> {
    let v = match obj.get(key) {
        None | Some(Value::Null) => return Ok(Decimal::ZERO),
        Some(Value::String(s)) if s.trim().is_empty() => return Ok(Decimal::ZERO),
        Some(v @ (Value::Number(_) | Value::String(_))) => json_decimal(v),
        Some(_) => None,
    };
    v.filter(|d| *d >= Decimal::ZERO && *d <= Decimal::from(max))
        .map(|d| {
            d.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero)
                .normalize()
        })
        .ok_or_else(|| invalid(format!("{field} must be a number from 0 to {max}")))
}

fn text(obj: &Map<String, Value>, key: &str, field: &str, max: usize) -> Result<String, AppError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) if s.chars().count() <= max => Ok(s.trim().to_string()),
        Some(Value::String(_)) => Err(invalid(format!("{field} can be at most {max} characters"))),
        Some(_) => Err(invalid(format!("{field} must be text"))),
    }
}

fn whole(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| {
            n.as_f64()
                .filter(|f| f.fract() == 0.0 && f.abs() < 1e15)
                .map(|f| f as i64)
        }),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn list<'a>(obj: &'a Map<String, Value>, key: &str, max: usize) -> Result<&'a [Value], AppError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(a)) if a.len() <= max => Ok(a),
        Some(Value::Array(_)) => Err(invalid(format!("{key} can have at most {max} lines"))),
        Some(_) => Err(invalid(format!("{key} must be a list"))),
    }
}

impl QuoteInputs {
    /// Reads and checks the inputs from a request body (or a stored row).
    /// Refused with a 400 that names the field when anything can't be used.
    pub fn parse(raw: &Value) -> Result<QuoteInputs, AppError> {
        let obj = raw
            .as_object()
            .ok_or_else(|| invalid("inputs must be an object".into()))?;
        let guests = obj
            .get("guests")
            .and_then(whole)
            .filter(|g| (1..=MAX_GUESTS).contains(g))
            .ok_or_else(|| {
                invalid(format!(
                    "guests must be a whole number from 1 to {MAX_GUESTS}"
                ))
            })?;

        let mut courses = vec![];
        for (i, c) in list(obj, "courses", MAX_COURSES)?.iter().enumerate() {
            let at = format!("courses[{i}]");
            let c = c
                .as_object()
                .ok_or_else(|| invalid(format!("{at} must be an object")))?;
            let recipe_ids = match c.get("recipe_ids") {
                None | Some(Value::Null) => vec![],
                Some(Value::Array(ids)) if ids.len() <= MAX_RECIPES_PER_COURSE => ids
                    .iter()
                    .map(|v| whole(v).filter(|id| *id > 0))
                    .collect::<Option<Vec<i64>>>()
                    .ok_or_else(|| invalid(format!("{at}.recipe_ids must be recipe ids")))?,
                Some(_) => {
                    return Err(invalid(format!(
                        "{at}.recipe_ids must be a list of at most {MAX_RECIPES_PER_COURSE} recipe ids"
                    )));
                }
            };
            courses.push(QuoteCourse {
                name: text(c, "name", &format!("{at}.name"), MAX_NAME_LEN)?,
                recipe_ids: dedup_keep_order(recipe_ids),
                food_cost_per_guest: amount(
                    c,
                    "food_cost_per_guest",
                    &format!("{at}.food_cost_per_guest"),
                    10_000,
                    2,
                )?,
            });
        }

        let mut extras = vec![];
        for (i, e) in list(obj, "extras", MAX_EXTRAS)?.iter().enumerate() {
            let at = format!("extras[{i}]");
            let e = e
                .as_object()
                .ok_or_else(|| invalid(format!("{at} must be an object")))?;
            extras.push(QuoteExtra {
                description: text(e, "description", &format!("{at}.description"), MAX_NAME_LEN)?,
                amount: amount(e, "amount", &format!("{at}.amount"), 1_000_000, 2)?,
            });
        }

        let round_to = match obj.get("round_to") {
            None | Some(Value::Null) => 0,
            Some(v) => whole(v)
                .filter(|r| ROUND_TO_OPTIONS.contains(r))
                .ok_or_else(|| invalid("round_to must be 0, 1, 5 or 10".into()))?,
        };
        let price_per_guest = match obj.get("price_per_guest") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(_) => Some(amount(
                obj,
                "price_per_guest",
                "price_per_guest",
                100_000,
                2,
            )?),
        };
        let deposit_mode = match obj.get("deposit_mode").and_then(Value::as_str) {
            None | Some("percent") => QuoteDepositMode::Percent,
            Some("amount") => QuoteDepositMode::Amount,
            Some(_) => return Err(invalid("deposit_mode must be percent or amount".into())),
        };
        let deposit_value = match deposit_mode {
            QuoteDepositMode::Percent => {
                amount(obj, "deposit_value", "deposit_value (percent)", 100, 2)?
            }
            QuoteDepositMode::Amount => amount(
                obj,
                "deposit_value",
                "deposit_value (dollars)",
                MAX_TOTAL,
                2,
            )?,
        };

        Ok(QuoteInputs {
            guests,
            courses,
            labour_hours: amount(obj, "labour_hours", "labour_hours", 1_000, 2)?,
            hourly_rate: amount(obj, "hourly_rate", "hourly_rate", 1_000, 2)?,
            extras,
            travel_miles: amount(obj, "travel_miles", "travel_miles", 10_000, 1)?,
            travel_rate: amount(obj, "travel_rate", "travel_rate", 100, 3)?,
            margin_pct: amount(obj, "margin_pct", "margin_pct", MAX_MARGIN_PCT, 2)?,
            price_per_guest,
            round_to,
            service_fee_pct: amount(
                obj,
                "service_fee_pct",
                "service_fee_pct",
                MAX_SERVICE_FEE_PCT,
                2,
            )?,
            tax_pct: amount(obj, "tax_pct", "tax_pct", MAX_TAX_PCT, 4)?,
            deposit_mode,
            deposit_value,
        })
    }

    /// Every recipe id the courses name, once each.
    pub fn recipe_ids(&self) -> Vec<i64> {
        dedup_keep_order(
            self.courses
                .iter()
                .flat_map(|c| c.recipe_ids.iter().copied())
                .collect(),
        )
    }
}

fn dedup_keep_order(ids: Vec<i64>) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::with_capacity(ids.len());
    for id in ids {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

// ── Pricing ───────────────────────────────────────────────────────────────────

fn cents(d: Decimal) -> i64 {
    money::to_cents(d)
}

/// `pct` percent of `amount_cents`, half a cent up: the invoice's tax rounding.
fn pct_of(amount_cents: i64, pct: Decimal) -> i64 {
    cents(money::pct_of_money(money::from_cents(amount_cents), pct))
}

/// `ceil(n / d)` for n ≥ 0, d > 0.
fn div_ceil(n: i128, d: i128) -> i128 {
    (n + d - 1) / d
}

/// Price one guest for a cost, a margin and a rounding step:
/// cost ÷ guests ÷ (1 − margin), up to the next cent, then up to the step.
fn suggested_per_guest(cost_cents: i64, guests: i64, margin_pct: Decimal, round_to: i64) -> i64 {
    // The margin to hundredths of a percent, so the division stays in integers.
    let margin_bp = i128::from(cents(margin_pct)).clamp(0, 9_000);
    let keep_bp = 10_000 - margin_bp;
    let raw = div_ceil(
        i128::from(cost_cents) * 10_000,
        keep_bp * i128::from(guests),
    );
    let step = i128::from(round_to) * 100;
    let rounded = if step > 0 {
        div_ceil(raw, step) * step
    } else {
        raw
    };
    i64::try_from(rounded).unwrap_or(i64::MAX)
}

/// The quote comes to more than [`MAX_TOTAL`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TooLarge;

impl From<TooLarge> for AppError {
    fn from(_: TooLarge) -> Self {
        AppError::validation(format!(
            "This quote comes to more than ${MAX_TOTAL}: check the guests and amounts"
        ))
    }
}

/// One line of the invoice draft a quote makes, in cents.
#[derive(Debug, Clone, PartialEq)]
pub struct QuoteLine {
    pub description: String,
    /// Whole guests for the menu line, 1 for the others.
    pub quantity: i64,
    pub unit_cents: i64,
    pub amount_cents: i64,
}

/// "Spring supper: 4-course menu, per guest" (the event's name, else "Event menu").
pub fn menu_description(event_name: &str, courses: usize) -> String {
    let name = if event_name.trim().is_empty() {
        "Event menu"
    } else {
        event_name.trim()
    };
    match courses {
        0 => format!("{name}, per guest"),
        1 => format!("{name}: 1-course menu, per guest"),
        n => format!("{name}: {n}-course menu, per guest"),
    }
}

fn fmt_pct(p: Decimal) -> String {
    p.normalize().to_string()
}

/// A rate a mile: "$0.70", or "$0.655" when it has a third decimal.
fn fmt_rate(rate: Decimal) -> String {
    let mut r = rate.round_dp(3).normalize();
    if r.scale() < 2 {
        r.rescale(2);
    }
    format!("${r}")
}

/// The invoice draft's lines for a quote: the menu (guests × price per guest),
/// then the service fee, each extra and travel. Lines that come to $0 are left
/// out, except the menu.
pub fn invoice_lines(inputs: &QuoteInputs, event_name: &str, p: &QuotePricing) -> Vec<QuoteLine> {
    let mut lines = vec![QuoteLine {
        description: menu_description(event_name, inputs.courses.len()),
        quantity: inputs.guests,
        unit_cents: p.per_guest_cents,
        amount_cents: p.menu_cents,
    }];
    let one = |description: String, c: i64| QuoteLine {
        description,
        quantity: 1,
        unit_cents: c,
        amount_cents: c,
    };
    if p.service_fee_cents > 0 {
        lines.push(one(
            format!("Service fee ({}%)", fmt_pct(inputs.service_fee_pct)),
            p.service_fee_cents,
        ));
    }
    for e in &inputs.extras {
        let c = cents(e.amount);
        if c > 0 {
            let d = if e.description.is_empty() {
                "Extra"
            } else {
                e.description.as_str()
            };
            lines.push(one(d.to_string(), c));
        }
    }
    if p.travel_cents > 0 {
        lines.push(one(
            format!(
                "Travel ({} mi at {} a mile)",
                inputs.travel_miles.normalize(),
                fmt_rate(inputs.travel_rate)
            ),
            p.travel_cents,
        ));
    }
    lines
}

/// Prices a quote. Only refused when it comes to more than [`MAX_TOTAL`]
/// (every input is already in range from [`QuoteInputs::parse`]).
pub fn price(inputs: &QuoteInputs) -> Result<QuotePricing, TooLarge> {
    let guests = inputs.guests.max(1);
    let mut warnings = vec![];

    let food_per_guest_cents: i64 = inputs
        .courses
        .iter()
        .map(|c| cents(c.food_cost_per_guest))
        .sum();
    let food_cents = food_per_guest_cents * guests;
    if food_cents == 0 {
        warnings.push(QuoteWarning::NoFoodCost);
    }
    let labour_cents = cents(money::quantity_times_rate(
        inputs.labour_hours,
        inputs.hourly_rate,
    ));
    if labour_cents == 0 {
        warnings.push(QuoteWarning::NoLabour);
    }
    let cost_cents = food_cents + labour_cents;
    let cost_per_guest_cents =
        i64::try_from(div_ceil(i128::from(cost_cents), i128::from(guests))).unwrap_or(i64::MAX);
    let suggested = suggested_per_guest(cost_cents, guests, inputs.margin_pct, inputs.round_to);
    let per_guest_cents = inputs.price_per_guest.map(cents).unwrap_or(suggested);
    let menu_cents = per_guest_cents.checked_mul(guests).ok_or(TooLarge)?;
    let profit_cents = menu_cents - cost_cents;
    if profit_cents < 0 {
        warnings.push(QuoteWarning::BelowCost);
    }

    let service_fee_cents = pct_of(menu_cents, inputs.service_fee_pct);
    let extras_cents: i64 = inputs.extras.iter().map(|e| cents(e.amount)).sum();
    let travel_cents = cents(money::quantity_times_rate(
        inputs.travel_miles,
        inputs.travel_rate,
    ));
    let subtotal_cents = menu_cents + service_fee_cents + extras_cents + travel_cents;
    if subtotal_cents > MAX_TOTAL * 100 {
        return Err(TooLarge);
    }
    let tax_cents = pct_of(subtotal_cents, inputs.tax_pct);
    let total_cents = subtotal_cents + tax_cents;
    if total_cents > MAX_TOTAL * 100 {
        return Err(TooLarge);
    }
    let deposit_cents = match inputs.deposit_mode {
        QuoteDepositMode::Percent => pct_of(total_cents, inputs.deposit_value),
        QuoteDepositMode::Amount => cents(inputs.deposit_value).min(total_cents),
    };
    let hours = inputs.labour_hours;
    let effective_hourly_cents = (hours > Decimal::ZERO)
        .then(|| cents(money::from_cents(labour_cents + profit_cents) / hours));
    let (margin_pct, markup_pct) = (
        pct(Decimal::from(profit_cents), Decimal::from(menu_cents)),
        (cost_cents > 0).then(|| pct(Decimal::from(profit_cents), Decimal::from(cost_cents))),
    );
    // Half up, like every other rounding here.
    let total_per_guest_cents = (total_cents * 2 + guests) / (2 * guests);

    Ok(QuotePricing {
        guests,
        food_per_guest_cents,
        food_cents,
        labour_cents,
        cost_cents,
        cost_per_guest_cents,
        suggested_per_guest_cents: suggested,
        per_guest_cents,
        custom_price: inputs.price_per_guest.is_some(),
        menu_cents,
        profit_cents,
        margin_pct,
        markup_pct,
        service_fee_cents,
        extras_cents,
        travel_cents,
        subtotal_cents,
        tax_cents,
        total_cents,
        total_per_guest_cents,
        deposit_cents,
        balance_cents: total_cents - deposit_cents,
        materials_cents: food_cents + extras_cents,
        effective_hourly_cents,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn dinner() -> Value {
        json!({
            "guests": 12,
            "courses": [
                { "name": "Starter", "recipe_ids": [], "food_cost_per_guest": 4.5 },
                { "name": "Main", "recipe_ids": [], "food_cost_per_guest": "11.25" },
                { "name": "Dessert", "food_cost_per_guest": 3 },
            ],
            "labour_hours": 6, "hourly_rate": 45,
            "extras": [{ "description": "Plate rentals", "amount": 60 }],
            "travel_miles": 20, "travel_rate": 0.7,
            "margin_pct": 30, "price_per_guest": null, "round_to": 5,
            "service_fee_pct": 18, "tax_pct": 8.75,
            "deposit_mode": "percent", "deposit_value": 25,
        })
    }

    #[test]
    fn prices_a_dinner_party_in_cents() {
        let inputs = QuoteInputs::parse(&dinner()).unwrap();
        let p = price(&inputs).unwrap();
        assert_eq!(p.food_per_guest_cents, 1875);
        assert_eq!(p.food_cents, 22_500);
        assert_eq!(p.labour_cents, 27_000);
        assert_eq!(p.cost_cents, 49_500);
        assert_eq!(p.cost_per_guest_cents, 4125);
        // 49 500 ÷ 12 ÷ 0.7 = 5892.86 → 5893¢ → next $5: $60.
        assert_eq!(p.suggested_per_guest_cents, 6000);
        assert_eq!(p.per_guest_cents, 6000);
        assert_eq!(p.menu_cents, 72_000);
        assert_eq!(p.profit_cents, 22_500);
        assert_eq!(p.margin_pct, d("31.3"));
        assert_eq!(p.markup_pct, Some(d("45.5")));
        assert_eq!(p.service_fee_cents, 12_960);
        assert_eq!(p.extras_cents, 6_000);
        assert_eq!(p.travel_cents, 1_400);
        assert_eq!(p.subtotal_cents, 92_360);
        // 923.60 × 8.75% = 80.815 → 80.82.
        assert_eq!(p.tax_cents, 8_082);
        assert_eq!(p.total_cents, 100_442);
        assert_eq!(p.total_per_guest_cents, 8_370);
        // 25% of 1004.42 = 251.105 → 251.11.
        assert_eq!(p.deposit_cents, 25_111);
        assert_eq!(p.balance_cents, 75_331);
        assert_eq!(p.materials_cents, 28_500);
        // (270 + 225) ÷ 6 h.
        assert_eq!(p.effective_hourly_cents, Some(8_250));
        assert!(p.warnings.is_empty());
    }

    #[test]
    fn rounds_up_to_the_cent_without_a_step() {
        let mut raw = dinner();
        raw["round_to"] = json!(0);
        let p = price(&QuoteInputs::parse(&raw).unwrap()).unwrap();
        assert_eq!(p.per_guest_cents, 5893);
        assert_eq!(p.menu_cents, 70_716);
        // At 0% margin the price is the break-even, rounded up.
        raw["margin_pct"] = json!(0);
        let p = price(&QuoteInputs::parse(&raw).unwrap()).unwrap();
        assert_eq!(p.per_guest_cents, 4125);
        assert!(p.profit_cents >= 0);
    }

    #[test]
    fn a_custom_price_below_cost_warns() {
        let mut raw = dinner();
        raw["price_per_guest"] = json!("40");
        let p = price(&QuoteInputs::parse(&raw).unwrap()).unwrap();
        assert!(p.custom_price);
        assert_eq!(p.suggested_per_guest_cents, 6000);
        assert_eq!(p.per_guest_cents, 4000);
        assert_eq!(p.profit_cents, 48_000 - 49_500);
        assert_eq!(p.warnings, vec![QuoteWarning::BelowCost]);
    }

    #[test]
    fn no_food_and_no_labour_warn() {
        let p = price(&QuoteInputs::parse(&json!({ "guests": 4 })).unwrap()).unwrap();
        assert_eq!(
            p.warnings,
            vec![QuoteWarning::NoFoodCost, QuoteWarning::NoLabour]
        );
        assert_eq!(p.total_cents, 0);
        assert_eq!(p.margin_pct, Decimal::ZERO);
        assert_eq!(p.markup_pct, None);
        assert_eq!(p.effective_hourly_cents, None);
    }

    #[test]
    fn a_fixed_deposit_is_capped_at_the_total() {
        let mut raw = dinner();
        raw["deposit_mode"] = json!("amount");
        raw["deposit_value"] = json!(300);
        let p = price(&QuoteInputs::parse(&raw).unwrap()).unwrap();
        assert_eq!(p.deposit_cents, 30_000);
        raw["deposit_value"] = json!(5000);
        let p = price(&QuoteInputs::parse(&raw).unwrap()).unwrap();
        assert_eq!(p.deposit_cents, p.total_cents);
        assert_eq!(p.balance_cents, 0);
    }

    #[test]
    fn invoice_lines_add_up_to_the_quote() {
        let inputs = QuoteInputs::parse(&dinner()).unwrap();
        let p = price(&inputs).unwrap();
        let lines = invoice_lines(&inputs, "Spring supper", &p);
        let names: Vec<&str> = lines.iter().map(|l| l.description.as_str()).collect();
        assert_eq!(
            names,
            [
                "Spring supper: 3-course menu, per guest",
                "Service fee (18%)",
                "Plate rentals",
                "Travel (20 mi at $0.70 a mile)",
            ]
        );
        assert_eq!(lines[0].quantity, 12);
        assert_eq!(lines[0].unit_cents, 6000);
        let sum: i64 = lines.iter().map(|l| l.amount_cents).sum();
        assert_eq!(sum, p.subtotal_cents);
        assert_eq!(menu_description("  ", 0), "Event menu, per guest");
        assert_eq!(
            menu_description("Brunch", 1),
            "Brunch: 1-course menu, per guest"
        );
    }

    #[test]
    fn tax_matches_the_invoice_rounding() {
        let mut raw = dinner();
        raw["tax_pct"] = json!(8.875);
        let inputs = QuoteInputs::parse(&raw).unwrap();
        let p = price(&inputs).unwrap();
        let subtotal = money::from_cents(p.subtotal_cents);
        assert_eq!(
            money::to_cents(money::pct_of_money(subtotal, d("8.875"))),
            p.tax_cents
        );
    }

    #[test]
    fn refuses_inputs_it_cannot_use() {
        let cases = [
            (json!({}), "guests"),
            (json!({ "guests": 0 }), "guests"),
            (json!({ "guests": 1.5 }), "guests"),
            (json!({ "guests": 10_001 }), "guests"),
            (json!({ "guests": 2, "margin_pct": 95 }), "margin_pct"),
            (json!({ "guests": 2, "tax_pct": -1 }), "tax_pct"),
            (json!({ "guests": 2, "tax_pct": "abc" }), "tax_pct"),
            (
                json!({ "guests": 2, "service_fee_pct": 51 }),
                "service_fee_pct",
            ),
            (json!({ "guests": 2, "round_to": 2 }), "round_to"),
            (
                json!({ "guests": 2, "deposit_mode": "half" }),
                "deposit_mode",
            ),
            (
                json!({ "guests": 2, "deposit_value": 101 }),
                "deposit_value",
            ),
            (json!({ "guests": 2, "courses": "soup" }), "courses"),
            (
                json!({ "guests": 2, "courses": [{ "food_cost_per_guest": true }] }),
                "courses[0].food_cost_per_guest",
            ),
            (
                json!({ "guests": 2, "courses": [{ "recipe_ids": [0] }] }),
                "courses[0].recipe_ids",
            ),
            (
                json!({ "guests": 2, "extras": [{ "amount": -5 }] }),
                "extras[0].amount",
            ),
            (
                json!({ "guests": 2, "extras": [{ "description": "x".repeat(201) }] }),
                "extras[0].description",
            ),
            (
                json!({ "guests": 2, "price_per_guest": "free" }),
                "price_per_guest",
            ),
        ];
        for (raw, field) in cases {
            let err = QuoteInputs::parse(&raw).expect_err(field);
            assert!(err.message.contains(field), "{raw}: {}", err.message);
        }
        let many: Vec<Value> = (0..31).map(|_| json!({})).collect();
        assert!(QuoteInputs::parse(&json!({ "guests": 2, "courses": many })).is_err());
    }

    #[test]
    fn rounds_inputs_and_drops_repeated_recipes() {
        let inputs = QuoteInputs::parse(&json!({
            "guests": "8", "labour_hours": 2.555, "tax_pct": 8.87549, "travel_rate": 0.6555,
            "courses": [{ "name": "  Soup ", "recipe_ids": [3, 3, "4"] }, { "recipe_ids": [4, 5] }],
        }))
        .unwrap();
        assert_eq!(inputs.guests, 8);
        assert_eq!(inputs.labour_hours, d("2.56"));
        assert_eq!(inputs.tax_pct, d("8.8755"));
        assert_eq!(inputs.travel_rate, d("0.656"));
        assert_eq!(inputs.courses[0].name, "Soup");
        assert_eq!(inputs.courses[0].recipe_ids, vec![3, 4]);
        assert_eq!(inputs.recipe_ids(), vec![3, 4, 5]);
        assert_eq!(inputs.deposit_mode, QuoteDepositMode::Percent);
    }

    #[test]
    fn stored_inputs_read_back_the_same() {
        let inputs = QuoteInputs::parse(&dinner()).unwrap();
        let stored = serde_json::to_value(&inputs).unwrap();
        assert_eq!(QuoteInputs::parse(&stored).unwrap(), inputs);
    }

    #[test]
    fn refuses_a_quote_too_large_for_an_invoice() {
        let raw = json!({
            "guests": 10_000, "price_per_guest": 100_000, "margin_pct": 0,
        });
        assert_eq!(price(&QuoteInputs::parse(&raw).unwrap()), Err(TooLarge));
        let raw = json!({
            "guests": 10_000,
            "courses": (0..30).map(|_| json!({ "food_cost_per_guest": 10_000 })).collect::<Vec<_>>(),
            "margin_pct": 90, "round_to": 10,
        });
        assert_eq!(price(&QuoteInputs::parse(&raw).unwrap()), Err(TooLarge));
    }
}
