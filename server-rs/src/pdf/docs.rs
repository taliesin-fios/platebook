// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! The data each PDF template reads: every string formatted here, the way
//! `client/src/utils/pdfGen.ts` and the invoice preview format them.

use chrono::NaiveDate;
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::{APP_NAME, Asset, logo_asset};
use crate::accounts::Settings;
use crate::allergens;
use crate::models::{GroceryItemRow, InvoiceLineItem};
use crate::money;
use crate::reminders::{PrepSheet, time_label};
use crate::routes::costs::js_num;
use crate::routes::grocery::GeneratedGroceryItem;
use crate::routes::invoices::InvoiceDetail;
use crate::routes::planner::PlannerResponse;
use crate::routes::quotes::QuoteDetail;
use crate::routes::sessions::SessionDetail;

/// "Sunday, March 15, 2026" (`EEEE, MMMM d, yyyy`).
pub fn long_date(d: Option<NaiveDate>) -> String {
    d.map(|d| d.format("%A, %B %-d, %Y").to_string())
        .unwrap_or_default()
}

/// "March 15, 2026" (`MMMM d, yyyy`).
pub fn month_day_year(d: Option<NaiveDate>) -> String {
    d.map(|d| d.format("%B %-d, %Y").to_string())
        .unwrap_or_default()
}

/// `$1234.50` (or `-$20.00`): integer-cents rounding, two decimals, like the
/// client's `fmtCents`. A negative line, such as a discount, keeps its sign
/// before the dollar sign.
pub fn usd(d: Option<Decimal>) -> String {
    let cents = money::to_cents(d.unwrap_or_default());
    let sign = if cents < 0 { "-" } else { "" };
    format!("{sign}${}", money::from_cents(cents.abs()))
}

fn business_name(settings: &Settings) -> String {
    settings
        .business_name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| APP_NAME.to_string())
}

fn website(settings: &Settings) -> String {
    settings.website.clone().unwrap_or_default()
}

/// `name.replace(/\s+/g, '-').toLowerCase()`, for filenames.
pub fn slug(name: Option<&str>, fallback: &str) -> String {
    let s = name
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    if s.is_empty() {
        fallback.to_string()
    } else {
        s
    }
}

fn serves(serving_size: Option<i32>) -> i32 {
    serving_size.filter(|n| *n != 0).unwrap_or(4)
}

fn string_list(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| match i {
                Value::String(s) => Some(s.clone()),
                Value::Null => None,
                other => Some(other.to_string()),
            })
            .collect(),
        // Older rows can still carry a JSON array as text.
        Some(Value::String(s)) => string_list(serde_json::from_str::<Value>(s).ok().as_ref()),
        _ => vec![],
    }
}

/// The allergens on file the app has no keywords for, so no dish was checked
/// against them.
fn unchecked_allergens(on_file: &[String]) -> Vec<&String> {
    on_file
        .iter()
        .filter(|a| allergens::known(a).is_none())
        .collect()
}

/// One line per allergen found in the session's dishes
/// (`allergens::session_conflicts`): the dishes that contain it.
fn allergen_matches(conflicts: &[allergens::DishConflict]) -> Vec<Value> {
    allergens::KEYWORDS
        .iter()
        .map(|(a, _)| *a)
        .filter_map(|a| {
            let dishes: Vec<&str> = conflicts
                .iter()
                .filter(|c| c.allergens.contains(&a))
                .map(|c| c.name.as_str())
                .collect();
            (!dishes.is_empty()).then(|| json!({ "allergen": a, "dishes": dishes }))
        })
        .collect()
}

// ── Meal plan (client PDF) ────────────────────────────────────────────────────

/// The meal plan's data. `conflicts` are the session's dishes that contain the
/// client's allergens (`allergens::session_conflicts`): the PDF names them, and
/// only says nothing matched when every allergen on file could be checked.
pub fn meal_plan(
    session: &SessionDetail,
    settings: &Settings,
    conflicts: &[allergens::DishConflict],
) -> Value {
    let date = session.session.session_date;
    let serving = serves(session.session.serving_size);
    // Only what the chef entered: dish names. Reheating, freezing and "use by"
    // guidance used to be guessed from dish names (any "bowl" got "warm
    // meatballs separately") and from the session date + 4 days; nothing in a
    // recipe records it, so the PDF no longer claims it.
    let dishes: Vec<Value> = session
        .dishes
        .iter()
        .map(|d| json!({ "name": d.recipe.name }))
        .collect();
    let on_file = string_list(session.client_allergens.as_ref());
    let unchecked = unchecked_allergens(&on_file);
    let contains = allergen_matches(conflicts);
    json!({
        "business": business_name(settings).to_uppercase(),
        "client": session.client_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "Client".into()),
        "date": long_date(date),
        "serves": serving,
        "dishes": dishes,
        "allergens": on_file,
        "contains": contains,
        "unchecked": unchecked,
        "website": website(settings),
    })
}

pub fn meal_plan_filename(session: &SessionDetail) -> String {
    format!(
        "meal-plan-{}-{}.pdf",
        slug(session.client_name.as_deref(), "client"),
        session
            .session
            .session_date
            .map(|d| d.to_string())
            .unwrap_or_else(|| "session".into())
    )
}

// ── Grocery list ──────────────────────────────────────────────────────────────

/// The PDF's store-section order; anything else is grouped under "Other".
const GROCERY_SECTIONS: &[&str] = &[
    "Produce",
    "Meat & Seafood",
    "Dairy & Eggs",
    "Pantry & Dry Goods",
    "Canned & Jarred",
    "Herbs & Spices",
    "Other",
];

/// One grocery row, stored or generated on the fly.
pub struct GroceryLine {
    pub name: String,
    pub quantity: String,
    pub section: String,
    pub sources: Vec<String>,
}

impl From<GroceryItemRow> for GroceryLine {
    fn from(r: GroceryItemRow) -> Self {
        GroceryLine {
            name: r.ingredient_name.unwrap_or_default(),
            quantity: r.total_quantity.unwrap_or_default(),
            section: r.store_section.unwrap_or_default(),
            sources: string_list(r.source_dishes.as_ref()),
        }
    }
}

impl From<GeneratedGroceryItem> for GroceryLine {
    fn from(r: GeneratedGroceryItem) -> Self {
        GroceryLine {
            name: r.ingredient_name,
            quantity: r.total_quantity,
            section: r.store_section,
            sources: r.source_dishes,
        }
    }
}

fn plural(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// Grocery lines grouped into the store sections the PDFs print, in
/// [`GROCERY_SECTIONS`] order, empty sections left out.
fn grocery_sections(items: Vec<GroceryLine>) -> Vec<Value> {
    let mut sections: Vec<(String, Vec<GroceryLine>)> = GROCERY_SECTIONS
        .iter()
        .map(|s| (s.to_string(), vec![]))
        .collect();
    for item in items {
        let idx = GROCERY_SECTIONS
            .iter()
            .position(|s| *s == item.section)
            .unwrap_or(GROCERY_SECTIONS.len() - 1);
        sections[idx].1.push(item);
    }
    sections
        .into_iter()
        .filter(|(_, items)| !items.is_empty())
        .map(|(name, items)| {
            json!({
                "name": name,
                "count": plural(items.len(), "item"),
                "items": items.iter().map(|i| json!({
                    "name": i.name,
                    "quantity": i.quantity,
                    "sources": i.sources.join(" · "),
                })).collect::<Vec<_>>(),
            })
        })
        .collect()
}

pub fn grocery(session: &SessionDetail, items: Vec<GroceryLine>, settings: &Settings) -> Value {
    json!({
        "business": business_name(settings).to_uppercase(),
        "client": session.client_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "Client".into()),
        "date": long_date(session.session.session_date),
        "serves": serves(session.session.serving_size),
        "notes": session.session.chef_notes.clone().unwrap_or_default(),
        "sections": grocery_sections(items),
        "website": website(settings),
    })
}

pub fn grocery_filename(session: &SessionDetail) -> String {
    format!(
        "grocery-{}-{}.pdf",
        slug(session.client_name.as_deref(), "client"),
        session
            .session
            .session_date
            .map(|d| d.to_string())
            .unwrap_or_else(|| "session".into())
    )
}

// ── Cook-day sheet (for the chef) ─────────────────────────────────────────────

/// "3 hours", "1 hour", "2.5 hours".
fn hours(h: Decimal) -> String {
    let n = js_num(h);
    if h == Decimal::ONE {
        format!("{n} hour")
    } else {
        format!("{n} hours")
    }
}

fn non_blank(s: &Option<String>) -> String {
    s.as_deref().map(str::trim).unwrap_or_default().to_string()
}

/// The chef's one-page sheet for the day: when and where, who to call, the
/// client's allergies and diet up top, the menu and the grocery checklist.
/// Read from the same [`PrepSheet`] as the day-before prep sheet email, and
/// the allergen matches the meal plan names. Never a fee, cost or margin.
/// `tz` is the account's time zone (`accounts::local_clock`): the session's
/// date and time are the chef's local ones, so it's only named.
pub fn cook_day(
    sheet: &PrepSheet,
    conflicts: &[allergens::DishConflict],
    groceries: Vec<GroceryLine>,
    settings: &Settings,
    tz: &str,
    today: NaiveDate,
) -> Value {
    let on_file = sheet.allergens();
    let unchecked = unchecked_allergens(&on_file);
    let time = time_label(sheet.session_time.as_deref()).unwrap_or_default();
    let window = sheet
        .session_window_hours
        .filter(|h| *h > Decimal::ZERO)
        .map(hours)
        .unwrap_or_default();
    let menu: Vec<Value> = sheet
        .dishes
        .iter()
        .map(|d| {
            let mut detail: Vec<String> = Vec::new();
            if let Some(c) = d.category.as_deref().filter(|c| !c.trim().is_empty()) {
                detail.push(c.trim().to_string());
            }
            if let Some(m) = d.prep_time_min.filter(|m| *m > 0) {
                detail.push(format!("Prep {m} min"));
            }
            if let Some(m) = d.cook_time_min.filter(|m| *m > 0) {
                detail.push(format!("Cook {m} min"));
            }
            json!({ "name": d.name, "detail": detail.join(" · ") })
        })
        .collect();
    json!({
        "business": business_name(settings).to_uppercase(),
        "client": Some(sheet.client_name.trim()).filter(|s| !s.is_empty()).unwrap_or("Client"),
        "date": long_date(sheet.session_date),
        "time": time,
        "window": window,
        "tz": if tz == "UTC" { String::new() } else { tz.replace('_', " ") },
        "serves": serves(sheet.serving_size),
        "address": non_blank(&sheet.address),
        "parking": non_blank(&sheet.parking_notes),
        "phone": non_blank(&sheet.client_phone),
        "notes": non_blank(&sheet.chef_notes),
        "allergens": on_file,
        "contains": allergen_matches(conflicts),
        "unchecked": unchecked,
        "diet": sheet.dietary_styles(),
        "dislikes": non_blank(&sheet.disliked_foods),
        "diet_notes": non_blank(&sheet.dietary_notes),
        "menu": menu,
        "sections": grocery_sections(groceries),
        "prepared": month_day_year(Some(today)),
        "website": website(settings),
    })
}

/// `cook-day-2026-03-15-morgan-lee.pdf`: ASCII letters, digits and dashes
/// only, the client's name cut to a few words.
pub fn cook_day_filename(date: Option<NaiveDate>, client_name: &str) -> String {
    let mut short = String::new();
    for c in client_name.to_lowercase().chars() {
        let c = if c.is_ascii_alphanumeric() { c } else { '-' };
        if c == '-' && (short.is_empty() || short.ends_with('-')) {
            continue;
        }
        if short.len() >= 24 {
            break;
        }
        short.push(c);
    }
    let short = short.trim_end_matches('-');
    let date = date
        .map(|d| d.to_string())
        .unwrap_or_else(|| "undated".into());
    format!(
        "cook-day-{date}-{}.pdf",
        if short.is_empty() { "client" } else { short }
    )
}

// ── Planner ingredient list ───────────────────────────────────────────────────

pub fn planner(
    plan: &PlannerResponse,
    serving_size: f64,
    today: NaiveDate,
    settings: &Settings,
) -> Value {
    let names = plan.recipe_names.clone().unwrap_or_default();
    let sections: Vec<Value> = plan
        .sections
        .iter()
        .map(|s| {
            json!({
                "name": s.section,
                "count": plural(s.items.len(), "item"),
                "items": s.items.iter().map(|i| json!({
                    "name": i.name,
                    "quantity": i.quantity,
                    "multi": i.multi_source,
                    "sources": i.source_dishes.join(" · "),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    json!({
        "business": business_name(settings).to_uppercase(),
        "date": month_day_year(Some(today)),
        "serves": js_num(Decimal::try_from(serving_size).unwrap_or(Decimal::from(4))),
        "recipes": if names.is_empty() { String::new() } else { format!("Recipes: {}", names.join(", ")) },
        "summary": format!(
            "{} · {}",
            plural(plan.total_items, "unique ingredient"),
            plural(names.len(), "recipe"),
        ),
        "sections": sections,
        "website": website(settings),
    })
}

// ── Invoice ───────────────────────────────────────────────────────────────────

fn opt(s: &Option<String>) -> String {
    s.clone().unwrap_or_default()
}

fn line_item(li: &InvoiceLineItem) -> Option<Value> {
    let amount = li.amount.unwrap_or_default();
    if li.description.is_empty() && amount.is_zero() {
        return None;
    }
    Some(json!({
        "description": if li.description.is_empty() { "—".to_string() } else { li.description.clone() },
        "quantity": li.quantity.map(js_num).unwrap_or_default(),
        "price": usd(li.unit_price),
        "amount": usd(li.amount),
    }))
}

/// The invoice data plus the chef's logo, if one is set.
pub fn invoice(inv: &InvoiceDetail, settings: &Settings) -> (Value, Option<Asset>) {
    let i = &inv.invoice;
    let business = i
        .business_name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| settings.business_name.clone())
        .unwrap_or_default();
    let tax_rate = i.tax_rate.unwrap_or_default();
    let logo = logo_asset(settings.logo_base64.as_deref());
    let data = json!({
        "logo": logo.as_ref().map(|a| a.path),
        "business": business,
        "chef_name": opt(&i.chef_name),
        "chef_email": opt(&i.chef_email),
        "chef_phone": opt(&i.chef_phone),
        "number": i.invoice_number.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "DRAFT".into()),
        "issued": month_day_year(i.issue_date),
        "due": month_day_year(i.due_date),
        "client_name": opt(&i.client_name),
        "client_email": opt(&i.client_email),
        "client_phone": opt(&i.client_phone),
        "client_address": opt(&i.client_address),
        "items": inv.line_items.iter().filter_map(line_item).collect::<Vec<_>>(),
        "subtotal": usd(i.subtotal),
        "tax": if tax_rate > Decimal::ZERO {
            json!({ "label": format!("Tax ({}%)", js_num(tax_rate)), "amount": usd(i.tax_amount) })
        } else {
            Value::Null
        },
        "total": usd(i.total),
        "message": opt(&i.message),
    });
    (data, logo)
}

pub fn invoice_filename(inv: &InvoiceDetail) -> String {
    format!(
        "invoice-{}.pdf",
        inv.invoice
            .invoice_number
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("INV-{}", inv.invoice.id))
    )
}

// ── Event quote ───────────────────────────────────────────────────────────────

fn cents_usd(cents: i64) -> String {
    usd(Some(money::from_cents(cents)))
}

/// The client's quote: the event, the menu (courses and the dishes named
/// from the chef's recipes), the price lines the invoice draft would get,
/// tax, total, per guest and deposit. Never the chef's costs or margin.
pub fn quote(q: &QuoteDetail, settings: &Settings, today: NaiveDate) -> (Value, Option<Asset>) {
    let p = &q.pricing;
    let logo = logo_asset(settings.logo_base64.as_deref());
    let dish = |id: &i64| {
        q.recipes
            .iter()
            .find(|r| r.id == *id)
            .map(|r| r.name.clone())
    };
    let menu: Vec<Value> = q
        .inputs
        .courses
        .iter()
        .filter_map(|c| {
            let dishes: Vec<String> = c.recipe_ids.iter().filter_map(dish).collect();
            (!c.name.is_empty() || !dishes.is_empty())
                .then(|| json!({ "name": c.name, "dishes": dishes }))
        })
        .collect();
    let items: Vec<Value> = crate::quotes::invoice_lines(&q.inputs, &q.event_name, p)
        .iter()
        .map(|l| {
            json!({
                "description": l.description,
                "quantity": l.quantity.to_string(),
                "price": cents_usd(l.unit_cents),
                "amount": cents_usd(l.amount_cents),
            })
        })
        .collect();
    let guests = if p.guests == 1 {
        "1 guest".to_string()
    } else {
        format!("{} guests", p.guests)
    };
    let data = json!({
        "logo": logo.as_ref().map(|a| a.path),
        "business": business_name(settings),
        "chef_name": opt(&settings.chef_name),
        "chef_email": opt(&settings.email),
        "chef_phone": opt(&settings.phone),
        "event": if q.event_name.is_empty() { "Your event".to_string() } else { q.event_name.clone() },
        "event_date": long_date(q.event_date),
        "guests": guests,
        "prepared": month_day_year(Some(today)),
        "client_name": opt(&q.client_name),
        "menu": menu,
        "items": items,
        "subtotal": cents_usd(p.subtotal_cents),
        "tax": if p.tax_cents > 0 || q.inputs.tax_pct > Decimal::ZERO {
            json!({ "label": format!("Tax ({}%)", js_num(q.inputs.tax_pct)), "amount": cents_usd(p.tax_cents) })
        } else {
            Value::Null
        },
        "total": cents_usd(p.total_cents),
        "per_guest": format!("{} a guest, all in", cents_usd(p.total_per_guest_cents)),
        "deposit": if p.deposit_cents > 0 {
            json!({ "amount": cents_usd(p.deposit_cents), "balance": cents_usd(p.balance_cents) })
        } else {
            Value::Null
        },
        "message": q.message,
        "terms": opt(&settings.booking_terms),
        "website": website(settings),
    });
    (data, logo)
}

/// `quote-spring-supper-2026-06-06.pdf`.
pub fn quote_filename(q: &QuoteDetail) -> String {
    let name = if q.event_name.is_empty() {
        q.client_name.as_deref()
    } else {
        Some(q.event_name.as_str())
    };
    let name: String = slug(name, "event")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    let date = q.event_date.map(|d| format!("-{d}")).unwrap_or_default();
    format!(
        "quote-{}{date}.pdf",
        if name.is_empty() { "event" } else { &name }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_like_the_client() {
        let d = NaiveDate::from_ymd_opt(2026, 3, 15);
        assert_eq!(long_date(d), "Sunday, March 15, 2026");
        assert_eq!(month_day_year(d), "March 15, 2026");
        assert_eq!(usd(Some(Decimal::new(12345, 1))), "$1234.50");
        assert_eq!(usd(None), "$0.00");
        assert_eq!(usd(Some(Decimal::new(-2000, 2))), "-$20.00");
        assert_eq!(usd(Some(Decimal::new(-6, 3))), "-$0.01");
        assert_eq!(slug(Some("Ann  Lee"), "client"), "ann-lee");
        assert_eq!(slug(None, "client"), "client");
    }

    #[test]
    fn cook_day_filenames_are_short_and_safe() {
        let d = NaiveDate::from_ymd_opt(2026, 3, 15);
        assert_eq!(
            cook_day_filename(d, "Morgan Lee"),
            "cook-day-2026-03-15-morgan-lee.pdf"
        );
        assert_eq!(
            cook_day_filename(d, "  #1 *Fan* \"O'Neil\"/../x "),
            "cook-day-2026-03-15-1-fan-o-neil-x.pdf"
        );
        assert_eq!(
            cook_day_filename(d, "The Very Long Household Name Family Trust"),
            "cook-day-2026-03-15-the-very-long-household.pdf"
        );
        assert_eq!(cook_day_filename(None, "Zoë"), "cook-day-undated-zo.pdf");
        assert_eq!(cook_day_filename(d, "李"), "cook-day-2026-03-15-client.pdf");
        assert_eq!(hours(Decimal::ONE), "1 hour");
        assert_eq!(hours(Decimal::new(25, 1)), "2.5 hours");
    }
}
