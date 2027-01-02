// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/routes/settings.js`.
//!
//! GET    /api/settings              — this account's settings + account meta
//! PUT    /api/settings              — partial update (only fields present change)
//! GET    /api/settings/export       — this account's data as JSON
//! DELETE /api/settings/clear-sample — remove the demo client and its history

use std::sync::LazyLock;

use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use regex::Regex;
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{Postgres, QueryBuilder};
use ts_rs::TS;

use crate::accounts::{self, Settings};
use crate::db::{Tenant, Tx};
use crate::error::{AppError, DbResult};
use crate::js;
use crate::models::{
    Client, GroceryItemRow, Ingredient, IntakeRow, InvoiceLineItem, InvoiceRow, RecipeRow,
    SessionRow, SessionTemplateRow,
};
use crate::routes::JsonBody;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(get_settings).put(put_settings))
        .route("/export", get(export))
        .route("/clear-sample", delete(clear_sample))
}

pub static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("valid regex"));

/// Field rules for PUT /api/settings. Anything not listed is ignored.
const TEXT_FIELDS: &[(&str, usize)] = &[
    ("business_name", 120),
    ("chef_name", 120),
    ("phone", 40),
    ("email", 254),
    ("website", 300),
    ("location", 120),
    ("payment_methods", 300),
    ("booking_terms", 4000),
    ("response_time_text", 120),
];

#[derive(Clone, Copy)]
enum Num {
    Decimal,
    Int,
    BigInt,
}

const NUMBER_FIELDS: &[(&str, f64, f64, Num)] = &[
    ("default_session_window", 0.5, 24.0, Num::Decimal),
    ("default_serving_size", 1.0, 100.0, Num::Int),
    ("default_service_fee", 0.0, 100_000.0, Num::Decimal),
    ("deposit_cents", 0.0, 10_000_000.0, Num::BigInt),
    ("cancellation_hours", 0.0, 720.0, Num::Int),
];

/// 2 MB image as a base64 data URL (the client caps uploads at 2 MB).
const MAX_LOGO_CHARS: usize = 2_800_000;

/// GET/PUT /api/settings: the settings row plus account meta.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct SettingsResponse {
    #[serde(flatten)]
    #[ts(flatten)]
    pub settings: Settings,
    pub slug: String,
    pub account_email: String,
    pub ai_configured: bool,
    /// Years with sessions that have miles (not Cancelled), newest first: the
    /// years the Mileage rates card lists besides the current one.
    pub mileage_years: Vec<i32>,
}

/// JS `.length` (UTF-16 code units).
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

async fn with_meta(state: &AppState, tx: &mut Tx, account_id: i64) -> DbResult<SettingsResponse> {
    let settings = accounts::get_settings(tx, account_id).await?;
    let account = accounts::get_account(tx, account_id).await?;
    let ai = crate::llm::load_settings(tx, account_id).await?;
    let mileage_years: Vec<i32> = sqlx::query_scalar(
        "SELECT DISTINCT EXTRACT(YEAR FROM session_date)::int AS year
         FROM sessions
         WHERE account_id = $1 AND miles_driven IS NOT NULL
           AND session_date IS NOT NULL AND status != 'Cancelled'
         ORDER BY year DESC",
    )
    .bind(account_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(SettingsResponse {
        settings,
        slug: account.as_ref().map(|a| a.slug.clone()).unwrap_or_default(),
        account_email: account.map(|a| a.email).unwrap_or_default(),
        ai_configured: crate::llm::resolve(state, account_id, &ai).is_ok(),
        mileage_years,
    })
}

async fn get_settings(
    State(state): State<AppState>,
    mut t: Tenant,
) -> DbResult<Json<SettingsResponse>> {
    let res = with_meta(&state, &mut t.tx, t.account.id).await?;
    t.tx.commit().await?;
    Ok(Json(res))
}

/// Creates the account's settings row if it has none (a no-op otherwise).
async fn insert_settings_row(tx: &mut Tx, account_id: i64) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO settings (account_id) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(account_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn put_settings(
    State(state): State<AppState>,
    mut t: Tenant,
    body: JsonBody,
) -> DbResult<Json<SettingsResponse>> {
    let id = t.account.id;
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new("UPDATE settings SET ");
    let mut sets = qb.separated(", ");
    let mut changed = false;

    for &(field, max) in TEXT_FIELDS {
        let Some(raw) = body.get(field) else { continue };
        let v = if raw.is_null() {
            String::new()
        } else {
            js::string(raw).trim().to_string()
        };
        if js_len(&v) > max {
            return Err(
                AppError::validation(format!("{field} must be {max} characters or fewer")).into(),
            );
        }
        if field == "email" && !v.is_empty() && !EMAIL_RE.is_match(&v) {
            return Err(AppError::validation("Invalid email format").into());
        }
        sets.push(format!("{field} = ")).push_bind_unseparated(v);
        changed = true;
    }

    for &(field, min, max, kind) in NUMBER_FIELDS {
        let Some(raw) = body.get(field) else { continue };
        if raw.is_null() || raw.as_str() == Some("") {
            continue;
        }
        let n = js::number(raw);
        if !n.is_finite() || n < min || n > max {
            return Err(AppError::validation(format!(
                "{field} must be between {} and {}",
                fmt_num(min),
                fmt_num(max)
            ))
            .into());
        }
        sets.push(format!("{field} = "));
        match kind {
            Num::Decimal => sets.push_bind_unseparated(js::decimal(n).unwrap_or_default()),
            Num::Int => sets.push_bind_unseparated(js_round(n) as i32),
            Num::BigInt => sets.push_bind_unseparated(js_round(n) as i64),
        };
        changed = true;
    }

    for field in ["remind_client", "remind_chef"] {
        if let Some(on) = body.opt_flag(field) {
            sets.push(format!("{field} = ")).push_bind_unseparated(on);
            changed = true;
        }
    }

    if let Some(raw) = body.get("timezone") {
        let tz = if raw.is_null() {
            String::new()
        } else {
            js::string(raw).trim().to_string()
        };
        // Postgres's own zone list: the reminder job converts with AT TIME ZONE.
        let known: bool = tz.is_empty()
            || (tz.len() <= 64
                && sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)",
                )
                .bind(&tz)
                .fetch_one(&mut *t.tx)
                .await?);
        if !known {
            return Err(AppError::validation("Unknown time zone").into());
        }
        sets.push("timezone = ")
            .push_bind_unseparated((!tz.is_empty()).then_some(tz));
        changed = true;
    }

    if body.has("invoice_prefix") {
        let p: String = body
            .str("invoice_prefix")
            .to_uppercase()
            .chars()
            .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            .take(8)
            .collect();
        let p = if p.is_empty() { "INV".to_string() } else { p };
        sets.push("invoice_prefix = ").push_bind_unseparated(p);
        changed = true;
    }

    if let Some(raw) = body.get("service_types") {
        let Value::Array(items) = raw else {
            return Err(AppError::validation("service_types must be an array").into());
        };
        let types: Vec<String> = items
            .iter()
            .take(12)
            .map(|t| js::string(t).chars().take(60).collect())
            .collect();
        sets.push("service_types = ")
            .push_bind_unseparated(json!(types));
        changed = true;
    }

    if let Some(raw) = body.get("cake_pricing") {
        sets.push("cake_pricing = ")
            .push_bind_unseparated(cake_pricing(raw)?);
        changed = true;
    }

    if let Some(raw) = body.get("home_kitchen") {
        sets.push("home_kitchen = ")
            .push_bind_unseparated(crate::routes::home_kitchen::setting(raw)?);
        changed = true;
    }

    if let Some(raw) = body.get("mileage_rates") {
        let patch = mileage_rates(raw)?;
        // Read under a row lock so two saves of different years both stick.
        // Make sure the row exists first: `FOR UPDATE` locks nothing when it
        // doesn't, and two first saves would each merge into an empty set.
        insert_settings_row(&mut t.tx, id).await?;
        let saved: Option<Value> = sqlx::query_scalar(
            "SELECT mileage_rates FROM settings WHERE account_id = $1 FOR UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut *t.tx)
        .await?;
        let rates = merge_mileage_rates(saved.as_ref(), patch)?;
        sets.push("mileage_rates = ").push_bind_unseparated(rates);
        changed = true;
    }

    if let Some(raw) = body.get("logo_base64") {
        let logo = if js::truthy(raw) { Some(raw) } else { None };
        let logo = match logo {
            None => None,
            Some(Value::String(s))
                if s.starts_with("data:image/") && js_len(s) <= MAX_LOGO_CHARS =>
            {
                Some(s.clone())
            }
            Some(_) => {
                return Err(AppError::validation("Logo must be an image under 2 MB").into());
            }
        };
        sets.push("logo_base64 = ").push_bind_unseparated(logo);
        changed = true;
    }

    if changed {
        insert_settings_row(&mut t.tx, id).await?;
        sets.push("updated_at = now()");
        qb.push(" WHERE account_id = ").push_bind(id);
        qb.build().execute(&mut *t.tx).await?;
    }

    let res = with_meta(&state, &mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(res))
}

/// Highest mileage rate accepted, in dollars per mile. Not a default: there
/// is none, the chef enters their own for each year (their tax adviser's, or
/// the IRS standard rate for the year).
pub const MAX_MILEAGE_RATE: Decimal = Decimal::from_parts(10, 0, 0, false, 0);

/// Years a mileage rate may be set for.
pub const MILEAGE_YEARS: std::ops::RangeInclusive<i32> = 2000..=2100;

/// Most years `settings.mileage_rates` may hold.
pub const MAX_MILEAGE_YEARS: usize = 50;

/// A change to `settings.mileage_rates`: rates to set and years to clear.
#[derive(Debug, PartialEq)]
pub enum MileageRatesPatch {
    /// `null`: clear every year.
    ClearAll,
    /// Each year in the body: `Some(rate)` sets it, `None` (null or blank)
    /// clears it. Years not in the body keep their rate.
    Years(Vec<(String, Option<Decimal>)>),
}

/// `mileage_rates` for PUT /api/settings: `null` clears every year; an object
/// of year to rate changes only the years it names (so a save from Profit &
/// Loss can set one year). Years are `"2000"` to `"2100"`; a rate is dollars
/// per mile from 0 to [`MAX_MILEAGE_RATE`], kept to a tenth of a cent
/// ($0.655), and null or blank clears that year. Anything else is a 400.
pub fn mileage_rates(raw: &Value) -> Result<MileageRatesPatch, AppError> {
    let obj = match raw {
        Value::Null => return Ok(MileageRatesPatch::ClearAll),
        Value::Object(o) => o,
        _ => return Err(AppError::validation("mileage_rates must be an object")),
    };
    let mut years = Vec::with_capacity(obj.len());
    for (key, v) in obj {
        let year = (key.len() == 4 && key.bytes().all(|b| b.is_ascii_digit()))
            .then(|| key.parse::<i32>().ok())
            .flatten()
            .filter(|y| MILEAGE_YEARS.contains(y))
            .ok_or_else(|| {
                AppError::validation(format!(
                    "mileage_rates years must be from {} to {}",
                    MILEAGE_YEARS.start(),
                    MILEAGE_YEARS.end()
                ))
            })?;
        let rate = crate::routes::opt_bounded_decimal(
            v,
            &format!("mileage_rates.{year}"),
            Decimal::ZERO,
            MAX_MILEAGE_RATE,
            3,
        )?;
        years.push((year.to_string(), rate));
    }
    Ok(MileageRatesPatch::Years(years))
}

/// Applies `patch` to the saved `settings.mileage_rates` (`None` when the
/// account has no settings row yet) and returns the object to store, with
/// rates as JSON numbers. More than [`MAX_MILEAGE_YEARS`] years is a 400.
pub fn merge_mileage_rates(
    saved: Option<&Value>,
    patch: MileageRatesPatch,
) -> Result<Value, AppError> {
    let mut rates = match (saved, &patch) {
        (_, MileageRatesPatch::ClearAll) => serde_json::Map::new(),
        (Some(Value::Object(o)), _) => o.clone(),
        _ => serde_json::Map::new(),
    };
    if let MileageRatesPatch::Years(years) = patch {
        for (year, rate) in years {
            match rate {
                Some(rate) => {
                    rates.insert(year, json!(rate));
                }
                None => {
                    rates.remove(&year);
                }
            }
        }
    }
    if rates.len() > MAX_MILEAGE_YEARS {
        return Err(AppError::validation(format!(
            "mileage_rates can hold at most {MAX_MILEAGE_YEARS} years"
        )));
    }
    // Years in order, so the stored object reads like the Settings card.
    let mut sorted: Vec<_> = rates.into_iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(Value::Object(sorted.into_iter().collect()))
}

/// Numeric keys of `settings.cake_pricing` and their allowed ranges.
const CAKE_PRICING_NUMBERS: &[(&str, f64, f64)] = &[
    ("hourly_rate", 0.0, 1_000.0),
    ("margin_pct", 0.0, 90.0),
    ("overhead_per_cake", 0.0, 10_000.0),
    ("overhead_monthly", 0.0, 1_000_000.0),
    ("cakes_per_month", 0.0, 10_000.0),
];

/// Text keys of `settings.cake_pricing` and the values each may take.
const CAKE_PRICING_CHOICES: &[(&str, &[&str])] = &[
    ("serving_style", &["party", "wedding"]),
    ("overhead_mode", &["per_cake", "monthly"]),
];

/// `round_to`: round the cake price up to the next whole $1, $5 or $10 (0 = to the cent).
const CAKE_PRICING_ROUND_TO: &[f64] = &[0.0, 1.0, 5.0, 10.0];

/// Validates the cake pricing calculator's defaults for PUT /api/settings:
/// `null` clears them; an object keeps only the known keys (each optional),
/// with numbers in range (money to the cent, other numbers to 2 places).
/// Anything else is a validation error, so a typo can't silently store junk.
pub fn cake_pricing(raw: &Value) -> Result<Option<Value>, AppError> {
    let obj = match raw {
        Value::Null => return Ok(None),
        Value::Object(o) => o,
        _ => return Err(AppError::validation("cake_pricing must be an object")),
    };
    let mut out = serde_json::Map::new();
    for &(key, min, max) in CAKE_PRICING_NUMBERS {
        let Some(v) = obj.get(key).filter(|v| !v.is_null()) else {
            continue;
        };
        let n = v
            .as_f64()
            .filter(|n| n.is_finite() && *n >= min && *n <= max);
        let Some(n) = n else {
            return Err(AppError::validation(format!(
                "cake_pricing.{key} must be a number between {} and {}",
                fmt_num(min),
                fmt_num(max)
            )));
        };
        let n = (n * 100.0).round() / 100.0;
        out.insert(key.into(), json!(n));
    }
    for &(key, allowed) in CAKE_PRICING_CHOICES {
        let Some(v) = obj.get(key).filter(|v| !v.is_null()) else {
            continue;
        };
        match v.as_str().filter(|s| allowed.contains(s)) {
            Some(s) => {
                out.insert(key.into(), json!(s));
            }
            None => {
                return Err(AppError::validation(format!(
                    "cake_pricing.{key} must be one of: {}",
                    allowed.join(", ")
                )));
            }
        }
    }
    if let Some(v) = obj.get("round_to").filter(|v| !v.is_null()) {
        match v.as_f64().filter(|n| CAKE_PRICING_ROUND_TO.contains(n)) {
            Some(n) => {
                out.insert("round_to".into(), json!(n as i64));
            }
            None => {
                return Err(AppError::validation(
                    "cake_pricing.round_to must be 0, 1, 5 or 10",
                ));
            }
        }
    }
    Ok(Some(Value::Object(out)))
}

/// `Math.round`: halves toward +infinity.
fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// A JS number as `String(n)` would print it.
fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// GET /api/settings/export — everything this account owns. Same layout as
/// the Node export (raw rows: JSON columns as JSON text), since it's an
/// archive format; see [`raw_json_columns`].
#[derive(Serialize)]
pub struct DataExport {
    pub exported_at: String,
    pub account: Option<Value>,
    pub settings: Settings,
    pub clients: Vec<Client>,
    pub recipes: Vec<RecipeRow>,
    pub ingredients: Vec<Ingredient>,
    pub sessions: Vec<SessionRow>,
    pub session_dishes: Vec<Value>,
    pub grocery_items: Vec<GroceryItemRow>,
    pub session_templates: Vec<SessionTemplateRow>,
    pub client_intakes: Vec<IntakeRow>,
    pub invoices: Vec<InvoiceRow>,
    pub invoice_line_items: Vec<InvoiceLineItem>,
    pub payment_events: Vec<Value>,
    /// Event quotes, with their pricing inputs as JSON (not text: the table
    /// is newer than the Node export).
    pub event_quotes: Vec<Value>,
    /// Other business expenses (amounts in cents, like the table).
    pub business_expenses: Vec<Value>,
}

async fn export(mut t: Tenant) -> DbResult<Response> {
    let id = t.account.id;
    let tx = &mut t.tx;
    macro_rules! all {
        ($ty:ty, $sql:expr) => {
            sqlx::query_as::<_, $ty>($sql)
                .bind(id)
                .fetch_all(&mut **tx)
                .await?
        };
    }
    let account: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'email', email, 'slug', slug,
                'onboarding_completed_at', to_char(onboarding_completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
                'created_at', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
         FROM accounts WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let settings = accounts::get_settings(tx, id).await?;
    let session_dishes: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(sd) FROM session_dishes sd JOIN sessions s ON s.id = sd.session_id
         WHERE s.account_id = $1 ORDER BY sd.id",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    let payment_events: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'intake_id', intake_id, 'invoice_id', invoice_id,
                'event_type', event_type,
                'amount', amount, 'currency', currency, 'status', status,
                'created_at', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
         FROM payment_events WHERE account_id = $1 ORDER BY id",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;

    let event_quotes: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'client_id', client_id, 'invoice_id', invoice_id,
                'status', status, 'event_name', event_name,
                'event_date', to_char(event_date, 'YYYY-MM-DD'), 'message', message, 'inputs', inputs,
                'created_at', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
                'updated_at', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
         FROM event_quotes WHERE account_id = $1 ORDER BY id",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;

    let business_expenses: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'expense_date', to_char(expense_date, 'YYYY-MM-DD'),
                'category', category, 'description', description,
                'amount_cents', amount_cents, 'client_id', client_id,
                'created_at', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
                'updated_at', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
         FROM business_expenses WHERE account_id = $1 ORDER BY id",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;

    let data = DataExport {
        exported_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        account,
        settings,
        clients: all!(
            Client,
            "SELECT * FROM clients WHERE account_id = $1 ORDER BY id"
        ),
        recipes: all!(
            RecipeRow,
            "SELECT * FROM recipes WHERE account_id = $1 ORDER BY id"
        ),
        ingredients: all!(
            Ingredient,
            "SELECT i.* FROM ingredients i JOIN recipes r ON r.id = i.recipe_id
             WHERE r.account_id = $1 ORDER BY i.id"
        ),
        sessions: all!(
            SessionRow,
            "SELECT * FROM sessions WHERE account_id = $1 ORDER BY id"
        ),
        session_dishes,
        grocery_items: all!(
            GroceryItemRow,
            "SELECT g.* FROM grocery_items g JOIN sessions s ON s.id = g.session_id
             WHERE s.account_id = $1 ORDER BY g.id"
        ),
        session_templates: all!(
            SessionTemplateRow,
            "SELECT * FROM session_templates WHERE account_id = $1 ORDER BY id"
        ),
        client_intakes: all!(
            IntakeRow,
            "SELECT * FROM client_intakes WHERE account_id = $1 ORDER BY id"
        ),
        invoices: all!(
            InvoiceRow,
            "SELECT * FROM invoices WHERE account_id = $1 ORDER BY id"
        ),
        invoice_line_items: all!(
            InvoiceLineItem,
            "SELECT li.* FROM invoice_line_items li JOIN invoices i ON i.id = li.invoice_id
             WHERE i.account_id = $1 ORDER BY li.id"
        ),
        payment_events,
        event_quotes,
        business_expenses,
    };
    t.tx.commit().await?;

    let mut data = serde_json::to_value(data).map_err(AppError::internal)?;
    raw_json_columns(&mut data);
    let stamp = chrono::Utc::now().format("%Y-%m-%d");
    let mut res = Json(data).into_response();
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"chef-data-{stamp}.json\""))
            .expect("ASCII header"),
    );
    Ok(res)
}

/// JSONB columns as the JSON text SQLite stored, per exported table.
const EXPORT_JSON_COLUMNS: &[(&str, &[&str])] = &[
    (
        "clients",
        &["allergens", "dietary_styles", "liked_proteins", "equipment"],
    ),
    ("recipes", &["key_overlap_ingredients"]),
    ("grocery_items", &["source_dishes"]),
    ("session_templates", &["recipe_ids"]),
    (
        "client_intakes",
        &["allergens", "dietary_styles", "liked_proteins"],
    ),
    ("invoices", &["recipes_summary"]),
];

/// Turns parsed JSON columns back into JSON text, like the Node export.
fn raw_json_columns(data: &mut Value) {
    let text = |v: &mut Value| {
        if !v.is_null() && !v.is_string() {
            *v = Value::String(v.to_string());
        }
    };
    for (table, cols) in EXPORT_JSON_COLUMNS {
        if let Some(Value::Array(rows)) = data.get_mut(*table) {
            for row in rows {
                for col in *cols {
                    if let Some(v) = row.get_mut(*col) {
                        text(v);
                    }
                }
            }
        }
    }
    if let Some(v) = data.pointer_mut("/settings/service_types") {
        text(v);
    }
}

/// DELETE /api/settings/clear-sample.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ClearSampleResponse {
    #[ts(type = "true")]
    pub success: bool,
    pub removed: usize,
    pub message: String,
}

async fn clear_sample(mut t: Tenant) -> DbResult<Json<ClearSampleResponse>> {
    let id = t.account.id;
    let samples: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM clients WHERE account_id = $1 AND is_sample")
            .bind(id)
            .fetch_all(&mut *t.tx)
            .await?;
    for client in &samples {
        // Invoices reference sessions (no cascade): remove them first, including
        // any invoice that only points at one of the sample client's sessions.
        // Their payment events (if any) are kept, detached.
        sqlx::query(
            "UPDATE payment_events SET invoice_id = NULL
              WHERE account_id = $1 AND invoice_id IN (
                SELECT id FROM invoices WHERE account_id = $1 AND (client_id = $2
                  OR session_id IN (SELECT id FROM sessions WHERE client_id = $2 AND account_id = $1)))",
        )
        .bind(id)
        .bind(client)
        .execute(&mut *t.tx)
        .await?;
        // Event quotes for the sample client stay, without the client or
        // the invoice removed here.
        sqlx::query(
            "UPDATE event_quotes SET invoice_id = NULL
              WHERE account_id = $1 AND invoice_id IN (
                SELECT id FROM invoices WHERE account_id = $1 AND (client_id = $2
                  OR session_id IN (SELECT id FROM sessions WHERE client_id = $2 AND account_id = $1)))",
        )
        .bind(id)
        .bind(client)
        .execute(&mut *t.tx)
        .await?;
        sqlx::query(
            "UPDATE event_quotes SET client_id = NULL WHERE account_id = $1 AND client_id = $2",
        )
        .bind(id)
        .bind(client)
        .execute(&mut *t.tx)
        .await?;
        // Business expenses stay too, without the sample client.
        sqlx::query(
            "UPDATE business_expenses SET client_id = NULL WHERE account_id = $1 AND client_id = $2",
        )
        .bind(id)
        .bind(client)
        .execute(&mut *t.tx)
        .await?;
        sqlx::query(
            "DELETE FROM invoices WHERE account_id = $1 AND (client_id = $2
               OR session_id IN (SELECT id FROM sessions WHERE client_id = $2 AND account_id = $1))",
        )
        .bind(id)
        .bind(client)
        .execute(&mut *t.tx)
        .await?;
        sqlx::query("DELETE FROM sessions WHERE client_id = $1 AND account_id = $2")
            .bind(client)
            .bind(id)
            .execute(&mut *t.tx)
            .await?;
        sqlx::query(
            "UPDATE client_intakes SET converted_client_id = NULL
             WHERE converted_client_id = $1 AND account_id = $2",
        )
        .bind(client)
        .bind(id)
        .execute(&mut *t.tx)
        .await?;
        sqlx::query("DELETE FROM clients WHERE id = $1 AND account_id = $2")
            .bind(client)
            .bind(id)
            .execute(&mut *t.tx)
            .await?;
    }
    t.tx.commit().await?;
    Ok(Json(ClearSampleResponse {
        success: true,
        removed: samples.len(),
        message: "Sample data cleared".into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cake_pricing_keeps_known_keys_in_range() {
        let v = cake_pricing(&json!({
            "hourly_rate": 32.505,
            "margin_pct": 30,
            "serving_style": "wedding",
            "overhead_mode": "monthly",
            "overhead_monthly": 400,
            "cakes_per_month": 12,
            "round_to": 5,
            "unknown": "dropped",
            "overhead_per_cake": null
        }))
        .unwrap()
        .unwrap();
        assert_eq!(
            v,
            json!({
                "hourly_rate": 32.51,
                "margin_pct": 30.0,
                "serving_style": "wedding",
                "overhead_mode": "monthly",
                "overhead_monthly": 400.0,
                "cakes_per_month": 12.0,
                "round_to": 5
            })
        );
    }

    #[test]
    fn mileage_rates_change_only_the_years_named() {
        let d = |s: &str| s.parse::<Decimal>().unwrap();
        assert_eq!(
            mileage_rates(&Value::Null).unwrap(),
            MileageRatesPatch::ClearAll
        );
        let patch = mileage_rates(&json!({
            "2025": 0.7, "2024": "0.655", "2023": "", "2022": null, "2021": 0.6555, "2020": 0,
            "2000": "10", "2100": 1
        }))
        .unwrap();
        assert_eq!(
            patch,
            MileageRatesPatch::Years(vec![
                ("2025".into(), Some(d("0.7"))),
                ("2024".into(), Some(d("0.655"))),
                ("2023".into(), None),
                ("2022".into(), None),
                ("2021".into(), Some(d("0.656"))),
                ("2020".into(), Some(d("0"))),
                ("2000".into(), Some(d("10"))),
                ("2100".into(), Some(d("1"))),
            ])
        );
        let saved = json!({ "2023": 0.6, "2019": 0.58, "2025": 0.1 });
        let merged = merge_mileage_rates(Some(&saved), patch).unwrap();
        assert_eq!(
            merged,
            json!({
                "2000": 10.0, "2019": 0.58, "2020": 0.0, "2021": 0.656, "2024": 0.655,
                "2025": 0.7, "2100": 1.0
            })
        );
        assert_eq!(
            merged.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["2000", "2019", "2020", "2021", "2024", "2025", "2100"],
            "years in order"
        );
        assert_eq!(
            merge_mileage_rates(Some(&saved), MileageRatesPatch::ClearAll).unwrap(),
            json!({})
        );
        assert_eq!(
            merge_mileage_rates(None, mileage_rates(&json!({ "2026": 0.7 })).unwrap()).unwrap(),
            json!({ "2026": 0.7 })
        );
    }

    #[test]
    fn mileage_rates_refuse_bad_years_rates_and_shapes() {
        for bad in [json!([0.7]), json!("0.7"), json!(0.7), json!(true)] {
            let err = mileage_rates(&bad).expect_err("refused");
            assert_eq!(err.message, "mileage_rates must be an object", "{bad}");
        }
        for year in [
            "1999", "2101", "25", "02025", "20x5", " 2025", "+202", "year",
        ] {
            let err = mileage_rates(&json!({ year: 0.7 })).expect_err(year);
            assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
            assert!(err.message.contains("from 2000 to 2100"), "{}", err.message);
        }
        for rate in [
            json!(-0.1),
            json!(10.5),
            json!("70 cents"),
            json!("6.55e-1"),
            json!(true),
            json!({}),
        ] {
            let err = mileage_rates(&json!({ "2025": rate })).expect_err("refused");
            assert!(
                err.message.contains("mileage_rates.2025"),
                "{}",
                err.message
            );
        }
        // At most 50 years, counting the ones already saved.
        let fifty: serde_json::Map<String, Value> =
            (2000..2050).map(|y| (y.to_string(), json!(0.5))).collect();
        let saved = Value::Object(fifty);
        let one_more = mileage_rates(&json!({ "2050": 0.5 })).unwrap();
        let err = merge_mileage_rates(Some(&saved), one_more).expect_err("51 years");
        assert!(err.message.contains("at most 50 years"), "{}", err.message);
        // Changing or clearing one of the fifty is fine.
        let change = mileage_rates(&json!({ "2049": 0.6, "2000": "" })).unwrap();
        assert_eq!(
            merge_mileage_rates(Some(&saved), change)
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            49
        );
    }

    #[test]
    fn cake_pricing_null_clears_and_empty_object_is_allowed() {
        assert_eq!(cake_pricing(&Value::Null).unwrap(), None);
        assert_eq!(cake_pricing(&json!({})).unwrap(), Some(json!({})));
    }

    #[test]
    fn cake_pricing_rejects_bad_values() {
        for bad in [
            json!("x"),
            json!([1]),
            json!({ "hourly_rate": -1 }),
            json!({ "hourly_rate": "25" }),
            json!({ "margin_pct": 95 }),
            json!({ "serving_style": "huge" }),
            json!({ "overhead_mode": 1 }),
            json!({ "round_to": 3 }),
        ] {
            assert!(cake_pricing(&bad).is_err(), "{bad} should be refused");
        }
    }
}
