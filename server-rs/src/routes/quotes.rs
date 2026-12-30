// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Event quotes for dinner parties and events (`event_quotes`, pricing in
//! `crate::quotes`).
//!
//! GET    /api/quotes                 — list, newest first (`?client_id=`)
//! POST   /api/quotes                 — save a new quote
//! POST   /api/quotes/price           — price inputs without saving (the page's live totals)
//! GET    /api/quotes/:id             — one quote, priced
//! PUT    /api/quotes/:id             — replace it (status kept when absent)
//! DELETE /api/quotes/:id             — remove it (an invoice made from it stays)
//! GET    /api/quotes/:id/pdf         — the client's quote as a PDF (no costs on it)
//! POST   /api/quotes/:id/invoice     — make an invoice draft from it (a repeat
//!                                      gets the live one already made)
//!
//! The app never sends a quote: the chef prints or downloads it and marks it
//! sent themselves.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use ts_rs::TS;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, DbResult};
use crate::money;
use crate::ownership::{Scoped, owned, owned_ids};
use crate::pdf::{self, Template, docs};
use crate::quotes::{self, MAX_MESSAGE_LEN, MAX_NAME_LEN, QuoteInputs, QuotePricing};
use crate::routes::invoices::{self, InvoiceDetail, MAX_MATERIALS_COST, NewDraft};
use crate::routes::sessions::body_date;
use crate::routes::{JsonBody, body_id, parse_id};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/price", post(preview))
        .route("/{id}", get(detail).put(update).delete(remove))
        .route("/{id}/pdf", get(quote_pdf))
        .route("/{id}/invoice", post(make_invoice))
}

pub const QUOTE_STATUSES: &[&str] = &["draft", "sent", "accepted", "declined"];

/// `event_quotes.status`.
#[derive(TS)]
#[ts(export, rename_all = "lowercase")]
pub enum QuoteStatus {
    Draft,
    Sent,
    Accepted,
    Declined,
}

/// A recipe named on the quote's menu.
#[derive(Debug, Serialize, FromRow, TS)]
#[ts(export)]
pub struct QuoteRecipe {
    #[ts(type = "number")]
    pub id: i64,
    pub name: String,
}

/// The invoice made from a quote.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct QuoteInvoice {
    #[ts(type = "number")]
    pub id: i64,
    pub invoice_number: Option<String>,
    #[ts(as = "crate::api_types::InvoiceStatus")]
    pub status: Option<String>,
    /// Voided or removed: a new invoice draft can be made.
    pub replaceable: bool,
}

/// GET /api/quotes/:id and every quote write.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct QuoteDetail {
    #[ts(type = "number")]
    pub id: i64,
    #[ts(type = "number | null")]
    pub client_id: Option<i64>,
    pub client_name: Option<String>,
    #[ts(as = "QuoteStatus")]
    pub status: String,
    pub event_name: String,
    #[ts(type = "string | null")]
    pub event_date: Option<NaiveDate>,
    pub message: String,
    pub inputs: QuoteInputs,
    pub pricing: QuotePricing,
    /// The recipes the courses name (removed recipes included, by name).
    pub recipes: Vec<QuoteRecipe>,
    pub invoice: Option<QuoteInvoice>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub updated_at: Option<DateTime<Utc>>,
}

/// GET /api/quotes row.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct QuoteListItem {
    #[ts(type = "number")]
    pub id: i64,
    #[ts(type = "number | null")]
    pub client_id: Option<i64>,
    pub client_name: Option<String>,
    #[ts(as = "QuoteStatus")]
    pub status: String,
    pub event_name: String,
    #[ts(type = "string | null")]
    pub event_date: Option<NaiveDate>,
    /// Null (with `total_cents`) for a stored quote that can't be read or
    /// priced: it is still listed, so one bad row doesn't hide the rest.
    #[ts(type = "number | null")]
    pub guests: Option<i64>,
    #[ts(type = "number | null")]
    pub total_cents: Option<i64>,
    #[ts(type = "number | null")]
    pub invoice_id: Option<i64>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub updated_at: Option<DateTime<Utc>>,
}

/// POST /api/quotes/:id/invoice.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct QuoteInvoiceResponse {
    /// False when the quote already had a live invoice draft (returned as is).
    pub created: bool,
    pub invoice: InvoiceDetail,
}

/// DELETE /api/quotes/:id.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct QuoteDeleteResponse {
    #[ts(type = "true")]
    pub success: bool,
}

#[derive(FromRow)]
struct QuoteRow {
    id: i64,
    client_id: Option<i64>,
    client_name: Option<String>,
    status: String,
    event_name: String,
    event_date: Option<NaiveDate>,
    message: String,
    inputs: Value,
    invoice_id: Option<i64>,
    invoice_number: Option<String>,
    invoice_status: Option<String>,
    invoice_deleted: Option<bool>,
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
}

const SELECT_QUOTE: &str =
    "SELECT q.id, q.client_id, c.name AS client_name, q.status, q.event_name,
        q.event_date, q.message, q.inputs, q.invoice_id, i.invoice_number,
        i.status AS invoice_status, (i.deleted_at IS NOT NULL) AS invoice_deleted,
        q.created_at, q.updated_at
   FROM event_quotes q
   LEFT JOIN clients c ON c.id = q.client_id AND c.account_id = q.account_id
   LEFT JOIN invoices i ON i.id = q.invoice_id AND i.account_id = q.account_id";

fn quote_not_found() -> AppError {
    AppError::not_found_msg("Quote not found")
}

/// Stored inputs, priced, or why they can't be.
fn try_price(inputs: &Value) -> Result<(QuoteInputs, QuotePricing), String> {
    let inputs = QuoteInputs::parse(inputs).map_err(|e| e.message)?;
    let pricing = quotes::price(&inputs).map_err(|_| "stored quote too large".to_string())?;
    Ok((inputs, pricing))
}

/// Stored inputs, priced. They were checked on the way in, so a failure here
/// is a server fault.
fn priced(inputs: &Value) -> Result<(QuoteInputs, QuotePricing), AppError> {
    try_price(inputs).map_err(AppError::internal)
}

/// The quote `id` (already checked to be the account's), with its pricing.
async fn load(conn: &mut PgConnection, account: i64, id: i64) -> Result<QuoteDetail, AppError> {
    let row = sqlx::query_as::<_, QuoteRow>(&format!(
        "{SELECT_QUOTE} WHERE q.id = $1 AND q.account_id = $2"
    ))
    .bind(id)
    .bind(account)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(quote_not_found)?;
    let (inputs, pricing) = priced(&row.inputs)?;
    let ids = inputs.recipe_ids();
    let recipes = if ids.is_empty() {
        vec![]
    } else {
        sqlx::query_as::<_, QuoteRecipe>(
            "SELECT id, name FROM recipes WHERE account_id = $1 AND id = ANY($2) ORDER BY id",
        )
        .bind(account)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?
    };
    Ok(QuoteDetail {
        id: row.id,
        client_id: row.client_id,
        client_name: row.client_name,
        status: row.status,
        event_name: row.event_name,
        event_date: row.event_date,
        message: row.message,
        inputs,
        pricing,
        recipes,
        invoice: row.invoice_id.map(|id| QuoteInvoice {
            id,
            replaceable: row.invoice_deleted.unwrap_or(false)
                || row.invoice_status.as_deref() == Some("void"),
            invoice_number: row.invoice_number,
            status: row.invoice_status,
        }),
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

async fn guard(t: &mut Tenant, raw_id: &str) -> Result<i64, AppError> {
    let id = parse_id(raw_id).ok_or_else(quote_not_found)?;
    let mine: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM event_quotes WHERE id = $1 AND account_id = $2)",
    )
    .bind(id)
    .bind(t.account.id)
    .fetch_one(&mut *t.tx)
    .await?;
    if mine { Ok(id) } else { Err(quote_not_found()) }
}

/// The quote fields from a request body, checked.
struct QuoteFields {
    client_id: Option<i64>,
    status: Option<String>,
    event_name: String,
    event_date: Option<NaiveDate>,
    message: String,
    inputs: QuoteInputs,
}

fn body_text(body: &JsonBody, key: &str, max: usize) -> Result<String, AppError> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) if s.chars().count() <= max => Ok(s.trim().to_string()),
        Some(Value::String(_)) => Err(AppError::validation(format!(
            "{key} can be at most {max} characters"
        ))),
        Some(_) => Err(AppError::validation(format!("{key} must be text"))),
    }
}

/// Inputs from the body: an object under `inputs`.
fn body_inputs(body: &JsonBody) -> Result<QuoteInputs, AppError> {
    QuoteInputs::parse(body.get("inputs").unwrap_or(&Value::Null))
}

/// Recipes named in the inputs must be this account's.
async fn check_recipes(
    conn: &mut PgConnection,
    account: i64,
    inputs: &QuoteInputs,
) -> Result<(), AppError> {
    let ids = inputs.recipe_ids();
    if owned_ids(&mut *conn, Scoped::Recipes, &ids, account)
        .await?
        .len()
        != ids.len()
    {
        return Err(AppError::validation("Recipe not found"));
    }
    Ok(())
}

async fn read_fields(t: &mut Tenant, body: &JsonBody) -> Result<QuoteFields, AppError> {
    let account = t.account.id;
    let client_id = match body.get("client_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        v => Some(body_id(v).ok_or_else(|| AppError::validation("Client not found"))?),
    };
    if let Some(c) = client_id
        && !owned(&mut t.tx, Scoped::Clients, c, account).await?
    {
        return Err(AppError::validation("Client not found"));
    }
    let status = match body.get("status") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if QUOTE_STATUSES.contains(&s.as_str()) => Some(s.clone()),
        Some(_) => {
            return Err(AppError::validation(format!(
                "status must be one of: {}",
                QUOTE_STATUSES.join(", ")
            )));
        }
    };
    let inputs = body_inputs(body)?;
    check_recipes(&mut t.tx, account, &inputs).await?;
    quotes::price(&inputs)?;
    Ok(QuoteFields {
        client_id,
        status,
        event_name: body_text(body, "event_name", MAX_NAME_LEN)?,
        event_date: body_date(body, "event_date")?,
        message: body_text(body, "message", MAX_MESSAGE_LEN)?,
        inputs,
    })
}

fn inputs_json(inputs: &QuoteInputs) -> Result<Value, AppError> {
    serde_json::to_value(inputs).map_err(AppError::internal)
}

async fn list(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Json<Vec<QuoteListItem>>> {
    let client = q.get("client_id").and_then(|c| parse_id(c));
    let rows = sqlx::query_as::<_, QuoteRow>(&format!(
        "{SELECT_QUOTE} WHERE q.account_id = $1 AND ($2::bigint IS NULL OR q.client_id = $2)
         ORDER BY q.updated_at DESC, q.id DESC"
    ))
    .bind(t.account.id)
    .bind(client)
    .fetch_all(&mut *t.tx)
    .await?;
    t.tx.commit().await?;
    let items = rows
        .into_iter()
        .map(|r| {
            // A stored quote that can't be priced is listed without its
            // numbers (and logged) rather than failing the whole list.
            let (guests, total_cents) = match try_price(&r.inputs) {
                Ok((inputs, pricing)) => (Some(inputs.guests), Some(pricing.total_cents)),
                Err(error) => {
                    tracing::warn!(
                        quote_id = r.id,
                        error = %error,
                        "stored quote can't be priced; listed without a total"
                    );
                    (None, None)
                }
            };
            QuoteListItem {
                id: r.id,
                client_id: r.client_id,
                client_name: r.client_name,
                status: r.status,
                event_name: r.event_name,
                event_date: r.event_date,
                guests,
                total_cents,
                invoice_id: r.invoice_id,
                updated_at: r.updated_at,
            }
        })
        .collect();
    Ok(Json(items))
}

/// POST /api/quotes/price `{ inputs }`: the pricing, saving nothing.
async fn preview(mut t: Tenant, body: JsonBody) -> DbResult<Json<QuotePricing>> {
    let inputs = body_inputs(&body)?;
    check_recipes(&mut t.tx, t.account.id, &inputs).await?;
    t.tx.commit().await?;
    Ok(Json(quotes::price(&inputs).map_err(AppError::from)?))
}

async fn create(mut t: Tenant, body: JsonBody) -> DbResult<(StatusCode, Json<QuoteDetail>)> {
    let f = read_fields(&mut t, &body).await?;
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO event_quotes (account_id, client_id, status, event_name, event_date, message, inputs)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(t.account.id)
    .bind(f.client_id)
    .bind(f.status.as_deref().unwrap_or("draft"))
    .bind(&f.event_name)
    .bind(f.event_date)
    .bind(&f.message)
    .bind(inputs_json(&f.inputs)?)
    .fetch_one(&mut *t.tx)
    .await?;
    let quote = load(&mut t.tx, t.account.id, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(quote)))
}

async fn detail(mut t: Tenant, Path(raw_id): Path<String>) -> DbResult<Json<QuoteDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let quote = load(&mut t.tx, t.account.id, id).await?;
    t.tx.commit().await?;
    Ok(Json(quote))
}

async fn update(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> DbResult<Json<QuoteDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let f = read_fields(&mut t, &body).await?;
    sqlx::query(
        "UPDATE event_quotes
            SET client_id = $3, status = COALESCE($4, status), event_name = $5, event_date = $6,
                message = $7, inputs = $8, updated_at = now()
          WHERE id = $1 AND account_id = $2",
    )
    .bind(id)
    .bind(t.account.id)
    .bind(f.client_id)
    .bind(f.status)
    .bind(&f.event_name)
    .bind(f.event_date)
    .bind(&f.message)
    .bind(inputs_json(&f.inputs)?)
    .execute(&mut *t.tx)
    .await?;
    let quote = load(&mut t.tx, t.account.id, id).await?;
    t.tx.commit().await?;
    Ok(Json(quote))
}

async fn remove(mut t: Tenant, Path(raw_id): Path<String>) -> DbResult<Json<QuoteDeleteResponse>> {
    let id = guard(&mut t, &raw_id).await?;
    sqlx::query("DELETE FROM event_quotes WHERE id = $1 AND account_id = $2")
        .bind(id)
        .bind(t.account.id)
        .execute(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(QuoteDeleteResponse { success: true }))
}

async fn quote_pdf(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<Response> {
    pdf::check_limit(&state, t.account.id).await?;
    let id = guard(&mut t, &raw_id).await?;
    let quote = load(&mut t.tx, t.account.id, id).await?;
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    let today = accounts::local_clock(&mut t.tx, t.account.id).await?.today;
    t.tx.commit().await?;
    let (data, logo) = docs::quote(&quote, &settings, today);
    let bytes = pdf::render_blocking(Template::Quote, data, logo.into_iter().collect()).await?;
    Ok(pdf::response(bytes, &docs::quote_filename(&quote)))
}

fn usd(cents: i64) -> String {
    docs::usd(Some(money::from_cents(cents)))
}

/// The invoice's private notes: how the quote was priced.
fn internal_notes(q: &QuoteDetail, materials_recorded: bool) -> String {
    let p = &q.pricing;
    let i = &q.inputs;
    let name = if q.event_name.is_empty() {
        "event quote".to_string()
    } else {
        format!("event quote \u{201c}{}\u{201d}", q.event_name)
    };
    let mut parts = vec![format!(
        "Made from the {name} for {} guests: food {} ({} a guest), {} h of your time {}, extras {}, travel {}.",
        p.guests,
        usd(p.food_cents),
        usd(p.food_per_guest_cents),
        i.labour_hours.normalize(),
        usd(p.labour_cents),
        usd(p.extras_cents),
        usd(p.travel_cents),
    )];
    parts.push(format!(
        "Cost {}, profit {} at a {}% margin.",
        usd(p.cost_cents),
        usd(p.profit_cents),
        p.margin_pct.normalize()
    ));
    if p.deposit_cents > 0 {
        parts.push(format!("Deposit to ask: {}.", usd(p.deposit_cents)));
    }
    if !materials_recorded {
        parts.push(format!(
            "Food and extras over {} can't be recorded for Profit & Loss.",
            usd(MAX_MATERIALS_COST * 100)
        ));
    }
    parts.join(" ")
}

async fn make_invoice(
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<(StatusCode, Json<QuoteInvoiceResponse>)> {
    let account = t.account.id;
    let id = guard(&mut t, &raw_id).await?;
    // Concurrent requests (a double click) take turns on the quote's row.
    sqlx::query("SELECT id FROM event_quotes WHERE id = $1 AND account_id = $2 FOR UPDATE")
        .bind(id)
        .bind(account)
        .execute(&mut *t.tx)
        .await?;
    let quote = load(&mut t.tx, account, id).await?;
    // One live invoice per quote: a repeat gets the one already made.
    if let Some(inv) = quote.invoice.as_ref().filter(|i| !i.replaceable) {
        let invoice = invoices::invoice_or_404(&mut t.tx, inv.id).await?;
        t.tx.commit().await?;
        return Ok((
            StatusCode::OK,
            Json(QuoteInvoiceResponse {
                created: false,
                invoice,
            }),
        ));
    }
    let p = &quote.pricing;
    if p.menu_cents <= 0 {
        return Err(AppError::validation("Set a price per guest before making an invoice").into());
    }
    let materials = (p.materials_cents <= MAX_MATERIALS_COST * 100)
        .then(|| money::from_cents(p.materials_cents));
    let draft = NewDraft {
        client_id: quote.client_id,
        date_label: docs::long_date(quote.event_date),
        internal_notes: internal_notes(&quote, materials.is_some()),
        tax_rate: quote.inputs.tax_pct,
        materials_cost: materials.filter(|m| *m > Decimal::ZERO),
        lines: quotes::invoice_lines(&quote.inputs, &quote.event_name, p),
    };
    let invoice_id = invoices::insert_draft(&mut t.tx, account, draft).await?;
    sqlx::query("UPDATE event_quotes SET invoice_id = $3, updated_at = now() WHERE id = $1 AND account_id = $2")
        .bind(id)
        .bind(account)
        .bind(invoice_id)
        .execute(&mut *t.tx)
        .await?;
    let invoice = invoices::invoice_or_404(&mut t.tx, invoice_id).await?;
    t.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(QuoteInvoiceResponse {
            created: true,
            invoice,
        }),
    ))
}
