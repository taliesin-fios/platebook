// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/routes/invoices.js`.
//!
//! GET    /api/invoices                          — list (client_id, session_id, status; status=overdue)
//! GET    /api/invoices/:id                      — one invoice with line items
//! POST   /api/invoices                          — blank invoice
//! POST   /api/invoices/from-session/:session_id
//! POST   /api/invoices/from-client/:client_id
//! PUT    /api/invoices/:id                      — with a line_items list: the whole invoice; without
//!                                                 line_items: only the fields sent (a line_items
//!                                                 that isn't a list is a 400; paid/void are terminal;
//!                                                 with line items, service_fee / grocery_total
//!                                                 alone don't change the totals; status "paid"
//!                                                 takes paid_on, payment_method and payment_note:
//!                                                 `invoice_payment.rs`)
//! POST   /api/invoices/:id/email                — email the PDF; draft → sent
//! PUT    /api/invoices/:id/payment              — a paid invoice's paid date, method, note
//!                                                 (not for one paid online; PUT /:id refuses
//!                                                 them on a paid invoice: 409 ALREADY_PAID)
//! DELETE /api/invoices/:id                      — paid: refused; void: soft delete
//! GET    /api/invoices/:id/pdf                  — the invoice as a PDF
//! GET    /api/invoices/:id/client-link          — the client's invoice link, to send again
//! Client (invoice link token, no login):
//!   GET  /api/invoices/:id/public?token=        — the invoice as the client sees it
//!   POST /api/invoices/:id/checkout?token=      — pay it online (Stripe)
//!
//! Money is integer-cents math (`money.rs`); totals are derived from line items
//! when present, else from the service fee + groceries + tax.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Datelike, Duration, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{FromRow, PgConnection, Postgres, QueryBuilder};
use ts_rs::TS;

use crate::accounts::{self, Settings};
use crate::db::{Tenant, begin_tenant};
use crate::email;
use crate::error::{AppError, BareResult};
use crate::js;
use crate::models::{InvoiceLineItem, InvoiceRow};
use crate::money;
use crate::ownership::{Scoped, owned};
use crate::pdf::{self, Template, docs};
use crate::rate_limit::ClientIp;
use crate::routes::intake::ClientLink;
use crate::routes::invoice_payment::{self, PAID_ONLINE_SQL};
use crate::routes::payments;
use crate::routes::sessions::{EmailSentResponse, body_date};
use crate::routes::{JsonBody, body_id, parse_id};
use crate::send_claim::{self, Target};
use crate::state::AppState;
use crate::stripe;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/{id}", get(detail).put(update).delete(remove))
        .route("/{id}/payment", put(invoice_payment::update))
        .route("/{id}/email", post(email_invoice))
        .route("/{id}/pdf", get(invoice_pdf))
        .route("/{id}/client-link", get(client_link))
        .route("/{id}/public", get(public_view))
        .route("/{id}/checkout", post(checkout))
        .route("/from-session/{session_id}", post(from_session))
        .route("/from-client/{client_id}", post(from_client))
}

/// GET /api/invoices/:id and every invoice mutation.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct InvoiceDetail {
    #[serde(flatten)]
    #[ts(flatten)]
    pub invoice: InvoiceRow,
    pub client_name_ref: Option<String>,
    pub client_email_ref: Option<String>,
    /// Paid online through Stripe ([`PAID_ONLINE_SQL`]): its payment can't be
    /// changed by hand.
    #[serde(serialize_with = "crate::serde_util::bool_as_int::serialize")]
    #[ts(type = "0 | 1")]
    pub paid_online: bool,
    pub line_items: Vec<InvoiceLineItem>,
}

#[derive(FromRow)]
struct DetailRow {
    #[sqlx(flatten)]
    invoice: InvoiceRow,
    client_name_ref: Option<String>,
    client_email_ref: Option<String>,
    paid_online: bool,
}

/// GET /api/invoices row.
#[derive(Debug, Serialize, FromRow, TS)]
#[ts(export)]
pub struct InvoiceListItem {
    #[ts(type = "number")]
    pub id: i64,
    pub invoice_number: Option<String>,
    #[ts(as = "crate::api_types::InvoiceStatus")]
    pub status: Option<String>,
    #[ts(type = "string | null")]
    pub issue_date: Option<NaiveDate>,
    #[ts(type = "string | null")]
    pub due_date: Option<NaiveDate>,
    pub client_name: Option<String>,
    #[ts(type = "number")]
    pub total: Option<Decimal>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string | null")]
    pub paid_at: Option<chrono::DateTime<Utc>>,
    #[ts(as = "Option<invoice_payment::PaymentMethod>")]
    pub payment_method: Option<String>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub created_at: Option<chrono::DateTime<Utc>>,
    #[ts(type = "number | null")]
    pub client_id: Option<i64>,
    #[ts(type = "number | null")]
    pub session_id: Option<i64>,
    pub client_name_ref: Option<String>,
    /// Last failed email of this invoice (cleared by a successful one).
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string | null")]
    pub email_failed_at: Option<chrono::DateTime<Utc>>,
}

fn invoice_not_found() -> AppError {
    AppError::not_found_msg("Invoice not found")
}

/// The `router.param('id')` guard.
pub(crate) async fn guard(t: &mut Tenant, raw_id: &str) -> Result<i64, AppError> {
    let id = parse_id(raw_id).ok_or_else(invoice_not_found)?;
    if !owned(&mut t.tx, Scoped::Invoices, id, t.account.id).await? {
        return Err(invoice_not_found());
    }
    Ok(id)
}

/// Port of `getInvoice(db, id)`.
async fn get_invoice(
    conn: &mut PgConnection,
    id: i64,
) -> Result<Option<InvoiceDetail>, sqlx::Error> {
    let Some(row) = sqlx::query_as::<_, DetailRow>(&format!(
        "SELECT i.*, c.name AS client_name_ref, c.email AS client_email_ref,
                COALESCE(i.status = 'paid' AND {PAID_ONLINE_SQL}, false) AS paid_online
         FROM invoices i LEFT JOIN clients c ON c.id = i.client_id
         WHERE i.id = $1"
    ))
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let line_items = sqlx::query_as::<_, InvoiceLineItem>(
        "SELECT * FROM invoice_line_items WHERE invoice_id = $1 ORDER BY sort_order ASC, id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(Some(InvoiceDetail {
        invoice: row.invoice,
        client_name_ref: row.client_name_ref,
        client_email_ref: row.client_email_ref,
        paid_online: row.paid_online,
        line_items,
    }))
}

pub(crate) async fn invoice_or_404(
    conn: &mut PgConnection,
    id: i64,
) -> Result<InvoiceDetail, AppError> {
    get_invoice(conn, id)
        .await?
        .ok_or_else(|| AppError::bare(StatusCode::NOT_FOUND, "Invoice not found"))
}

/// `parseFloat(v) || 0` as money.
fn money_val(v: Option<&Value>) -> Decimal {
    v.and_then(js::parse_float)
        .and_then(js::decimal)
        .unwrap_or_default()
}

/// A numeric body value stored as-is (`total_hours = 0` default etc.).
fn num_or_zero(body: &JsonBody, key: &str) -> Decimal {
    body.opt_decimal(key).unwrap_or_default()
}

/// Most a chef may record as an invoice's materials cost, in dollars.
pub const MAX_MATERIALS_COST: i64 = 1_000_000;

/// `materials_cost` in the body: absent (leave it as it is), null or blank
/// (clear it), or dollars from 0 up. Refused otherwise, since Profit & Loss
/// would quietly be wrong.
fn body_materials_cost(body: &JsonBody) -> Result<Option<Option<Decimal>>, AppError> {
    let cost = match body.get("materials_cost") {
        None => return Ok(None),
        Some(Value::Null) => return Ok(Some(None)),
        Some(Value::String(s)) if s.trim().is_empty() => return Ok(Some(None)),
        Some(v @ (Value::Number(_) | Value::String(_))) => js::decimal(js::number(v)),
        Some(_) => None,
    };
    cost.filter(|c| (Decimal::ZERO..=Decimal::from(MAX_MATERIALS_COST)).contains(c))
        .map(|c| Some(Some(money::round_money(c))))
        .ok_or_else(|| {
            AppError::validation(format!(
                "materials_cost must be a number from 0 to {MAX_MATERIALS_COST}"
            ))
        })
}

struct Totals {
    subtotal: Decimal,
    tax_amount: Decimal,
    total: Decimal,
}

fn compute_totals(service_fee: Decimal, grocery_total: Decimal, tax_rate: Decimal) -> Totals {
    let subtotal = money::add_money(&[service_fee, grocery_total]);
    let tax_amount = money::pct_of_money(subtotal, tax_rate);
    Totals {
        total: money::add_money(&[subtotal, tax_amount]),
        subtotal,
        tax_amount,
    }
}

/// A line item's amount: its `amount` when numeric, else quantity × unit
/// price. Used for both the stored line and the invoice totals, so they agree.
fn line_amount(li: &Value) -> Decimal {
    match li
        .get("amount")
        .and_then(js::parse_float)
        .filter(|f| f.is_finite())
    {
        Some(a) => money::round_money(js::decimal(a).unwrap_or_default()),
        None => {
            let num = |k: &str| {
                li.get(k)
                    .and_then(js::parse_float)
                    .filter(|f| f.is_finite())
                    .unwrap_or(0.0)
            };
            money::round_money(js::decimal(num("quantity") * num("unit_price")).unwrap_or_default())
        }
    }
}

/// The status in the body, if present: one of the four invoice statuses.
fn body_status(body: &JsonBody) -> Result<Option<String>, AppError> {
    match body.opt_text("status") {
        None => Ok(None),
        Some(s) if INVOICE_STATUSES.contains(&s.as_str()) => Ok(Some(s)),
        Some(_) => Err(AppError::validation(format!(
            "status must be one of: {}",
            INVOICE_STATUSES.join(", ")
        ))),
    }
}

const INVOICE_STATUSES: &[&str] = &["draft", "sent", "paid", "void"];

/// Totals from line items when there are any, else from the legacy fields.
fn body_totals(body: &JsonBody, line_items: &[Value]) -> Totals {
    let tax_rate = money_val(body.get("tax_rate"));
    if line_items.is_empty() {
        return compute_totals(
            money_val(body.get("service_fee")),
            money_val(body.get("grocery_total")),
            tax_rate,
        );
    }
    let amounts: Vec<Decimal> = line_items.iter().map(line_amount).collect();
    lines_totals(&amounts, tax_rate)
}

/// Totals from line amounts and a tax rate.
fn lines_totals(amounts: &[Decimal], tax_rate: Decimal) -> Totals {
    let subtotal = money::add_money(amounts);
    let tax_amount = money::pct_of_money(subtotal, tax_rate);
    Totals {
        total: money::add_money(&[subtotal, tax_amount]),
        subtotal,
        tax_amount,
    }
}

/// Totals from the invoice's saved line items when it has any, else from the
/// legacy fields, the way [`body_totals`] works them out for a body.
async fn saved_totals(
    conn: &mut PgConnection,
    invoice_id: i64,
    service_fee: Decimal,
    grocery_total: Decimal,
    tax_rate: Decimal,
) -> Result<Totals, AppError> {
    let amounts: Vec<Decimal> = sqlx::query_scalar(
        "SELECT COALESCE(amount, 0) FROM invoice_line_items WHERE invoice_id = $1",
    )
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(if amounts.is_empty() {
        compute_totals(service_fee, grocery_total, tax_rate)
    } else {
        lines_totals(&amounts, tax_rate)
    })
}

/// Text columns a partial update sets from a body key of the same name.
const TEXT_FIELDS: &[&str] = &[
    "client_name",
    "client_email",
    "client_address",
    "client_phone",
    "business_name",
    "chef_name",
    "chef_email",
    "chef_phone",
    "message",
    "internal_notes",
    "session_date_label",
    "session_start_time",
    "session_end_time",
];

fn line_items(body: &JsonBody) -> Vec<Value> {
    match body.get("line_items") {
        Some(Value::Array(a)) => a.clone(),
        _ => vec![],
    }
}

/// Replace all line items for an invoice (delete + re-insert).
async fn save_line_items(
    conn: &mut PgConnection,
    invoice_id: i64,
    items: &[Value],
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM invoice_line_items WHERE invoice_id = $1")
        .bind(invoice_id)
        .execute(&mut *conn)
        .await?;
    for li in items {
        let qty = li.get("quantity").and_then(js::parse_float);
        let price = li.get("unit_price").and_then(js::parse_float);
        let (Some(qty), Some(price)) = (
            qty.filter(|f| f.is_finite()),
            price.filter(|f| f.is_finite()),
        ) else {
            return Err(AppError::validation(
                "Line item quantity and unit_price must be numeric",
            ));
        };
        let amount = line_amount(li);
        let sort_order = li
            .get("sort_order")
            .filter(|v| !v.is_null())
            .and_then(js::integer)
            .unwrap_or(0);
        let description = li
            .get("description")
            .filter(|v| js::truthy(v))
            .map(js::string)
            .unwrap_or_default();
        sqlx::query(
            "INSERT INTO invoice_line_items (invoice_id, sort_order, description, quantity, unit_price, amount)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(invoice_id)
        .bind(sort_order as i32)
        .bind(description)
        .bind(js::decimal(qty).unwrap_or_default())
        .bind(js::decimal(price).unwrap_or_default())
        .bind(amount)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The account's invoice prefix: letters/digits only, at most 8, default INV.
pub fn invoice_prefix(settings: &Settings) -> String {
    let p: String = settings
        .invoice_prefix
        .clone()
        .unwrap_or_default()
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        .take(8)
        .collect();
    if p.is_empty() { "INV".into() } else { p }
}

/// SQLite `CAST(x AS INTEGER)`: the leading integer, else 0.
fn sqlite_int(s: &str) -> i64 {
    js::parse_int(&Value::String(s.to_string())).unwrap_or(0)
}

/// Next `PREFIX-YEAR-0001` for this account. Takes a per-account advisory lock
/// for the rest of the transaction so concurrent creates can't collide.
async fn next_invoice_number(
    conn: &mut PgConnection,
    account_id: i64,
) -> Result<String, sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(7101, $1::int)")
        .bind(account_id as i32)
        .execute(&mut *conn)
        .await?;
    let settings = accounts::get_settings(&mut *conn, account_id).await?;
    // The account's year, like the issue date: not the server's UTC one.
    let year = accounts::local_clock(&mut *conn, account_id)
        .await?
        .today
        .year();
    let prefix = format!("{}-{}-", invoice_prefix(&settings), year);
    let existing: Vec<String> = sqlx::query_scalar(
        "SELECT invoice_number FROM invoices WHERE account_id = $1 AND invoice_number LIKE $2",
    )
    .bind(account_id)
    .bind(format!("{prefix}%"))
    .fetch_all(&mut *conn)
    .await?;
    // MAX of the numeric suffix, so deletions never cause number reuse
    let max = existing
        .iter()
        .map(|n| sqlite_int(&n[prefix.len()..]))
        .max()
        .unwrap_or(0);
    Ok(format!("{prefix}{:04}", max + 1))
}

/// "2026-03-15" → "Sunday, March 15, 2026".
fn format_date_label(d: Option<NaiveDate>) -> String {
    d.map(|d| d.format("%A, %B %-d, %Y").to_string())
        .unwrap_or_default()
}

/// "09:00" + 3.5 hours → "12:30" (24-hour wrap).
fn add_hours_to_time(time: &str, hours: Decimal) -> String {
    let mut parts = time.split(':');
    let (Some(h), Some(m)) = (parts.next(), parts.next()) else {
        return String::new();
    };
    let (Ok(h), Ok(m)) = (h.trim().parse::<i64>(), m.trim().parse::<i64>()) else {
        return String::new();
    };
    let add = (hours * Decimal::from(60))
        .round_dp_with_strategy(0, rust_decimal::RoundingStrategy::MidpointAwayFromZero);
    let total = h * 60 + m + i64::try_from(add).unwrap_or(0);
    format!("{:02}:{:02}", (total / 60) % 24, total % 60)
}

/// Issue date (the account's local today) and due date, 14 days later.
async fn today_and_due(
    conn: &mut PgConnection,
    account_id: i64,
) -> Result<(NaiveDate, NaiveDate), sqlx::Error> {
    let today = accounts::local_clock(conn, account_id).await?.today;
    Ok((today, today + Duration::days(14)))
}

async fn list(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> BareResult<Json<Vec<InvoiceListItem>>> {
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(
        "SELECT i.id, i.invoice_number, i.status, i.issue_date, i.due_date,
                i.client_name, i.total, i.paid_at, i.payment_method, i.created_at, i.client_id, i.session_id,
                c.name AS client_name_ref, i.email_failed_at
         FROM invoices i LEFT JOIN clients c ON c.id = i.client_id
         WHERE i.deleted_at IS NULL AND i.account_id = ",
    );
    qb.push_bind(t.account.id);
    if let Some(c) = q.get("client_id").filter(|c| !c.is_empty()) {
        qb.push(" AND i.client_id = ")
            .push_bind(parse_id(c).unwrap_or(-1));
    }
    if let Some(s) = q.get("session_id").filter(|s| !s.is_empty()) {
        qb.push(" AND i.session_id = ")
            .push_bind(parse_id(s).unwrap_or(-1));
    }
    let overdue = q.get("status").is_some_and(|s| s == "overdue");
    if overdue {
        // The rule of the dashboard's overdue count (costs summary): sent,
        // unpaid and due before the account's local today.
        let today = accounts::local_clock(&mut t.tx, t.account.id).await?.today;
        qb.push(" AND i.status = 'sent' AND i.due_date < ")
            .push_bind(today);
    } else if let Some(s) = q.get("status").filter(|s| !s.is_empty()) {
        qb.push(" AND i.status = ").push_bind(s.clone());
    }
    // Overdue ones oldest due date first: the order a chef follows up in.
    qb.push(if overdue {
        " ORDER BY i.due_date ASC, i.id ASC"
    } else {
        " ORDER BY i.created_at DESC, i.id DESC"
    });
    let rows = qb
        .build_query_as::<InvoiceListItem>()
        .fetch_all(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(rows))
}

async fn detail(mut t: Tenant, Path(raw_id): Path<String>) -> BareResult<Json<InvoiceDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(inv))
}

async fn create(mut t: Tenant, body: JsonBody) -> BareResult<(StatusCode, Json<InvoiceDetail>)> {
    let account = t.account.id;
    let client_id = body
        .truthy("client_id")
        .then(|| body_id(body.get("client_id")))
        .flatten();
    if body.truthy("client_id")
        && !matches!(client_id, Some(c) if owned(&mut t.tx, Scoped::Clients, c, account).await?)
    {
        return Err(AppError::validation("Client not found").into());
    }
    let session_id = body
        .truthy("session_id")
        .then(|| body_id(body.get("session_id")))
        .flatten();
    if body.truthy("session_id")
        && !matches!(session_id, Some(s) if owned(&mut t.tx, Scoped::Sessions, s, account).await?)
    {
        return Err(AppError::validation("Session not found").into());
    }
    let settings = accounts::get_settings(&mut t.tx, account).await?;
    let items = line_items(&body);
    let totals = body_totals(&body, &items);
    let status = body_status(&body)?.unwrap_or_else(|| "draft".into());
    // Created as paid: when and how, like marking it paid later.
    let payment = if status == "paid" {
        let issue_date = body_date(&body, "issue_date")?;
        Some(invoice_payment::new_payment(&mut t.tx, account, &body, issue_date).await?)
    } else {
        None
    };
    let number = next_invoice_number(&mut t.tx, account).await?;
    let text = |k: &str| body.text_or_empty(k);
    let business = body
        .text_or_none("business_name")
        .or(settings.business_name.clone().filter(|b| !b.is_empty()))
        .unwrap_or_default();

    let id: i64 = sqlx::query_scalar(
        "INSERT INTO invoices (
           account_id, client_id, session_id, invoice_number, status,
           issue_date, due_date,
           client_name, client_email, client_address, client_phone,
           business_name, chef_name, chef_email, chef_phone,
           message, internal_notes,
           session_date_label, recipes_summary,
           session_start_time, session_end_time, total_hours,
           container_count, store_trip, grocery_total, service_fee,
           subtotal, tax_rate, tax_amount, total, materials_cost,
           paid_at, payment_method, payment_note, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
                   $23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34, now())
         RETURNING id",
    )
    .bind(account)
    .bind(client_id)
    .bind(session_id)
    .bind(&number)
    .bind(status)
    .bind(body_date(&body, "issue_date")?)
    .bind(body_date(&body, "due_date")?)
    .bind(text("client_name"))
    .bind(text("client_email"))
    .bind(text("client_address"))
    .bind(text("client_phone"))
    .bind(business)
    .bind(text("chef_name"))
    .bind(text("chef_email"))
    .bind(text("chef_phone"))
    .bind(text("message"))
    .bind(text("internal_notes"))
    .bind(text("session_date_label"))
    .bind(body.get("recipes_summary").cloned().unwrap_or(json!([])))
    .bind(text("session_start_time"))
    .bind(text("session_end_time"))
    .bind(num_or_zero(&body, "total_hours"))
    .bind(body.opt_i64("container_count").unwrap_or(0) as i32)
    .bind(body.truthy("store_trip"))
    .bind(num_or_zero(&body, "grocery_total"))
    .bind(num_or_zero(&body, "service_fee"))
    .bind(totals.subtotal)
    .bind(num_or_zero(&body, "tax_rate"))
    .bind(totals.tax_amount)
    .bind(totals.total)
    .bind(body_materials_cost(&body)?.flatten())
    .bind(payment.as_ref().map(|p| p.paid_at))
    .bind(payment.as_ref().and_then(|p| p.method))
    .bind(payment.and_then(|p| p.note))
    .fetch_one(&mut *t.tx)
    .await?;
    save_line_items(&mut t.tx, id, &items).await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(inv)))
}

#[derive(FromRow)]
struct SessionForInvoice {
    client_id: i64,
    session_date: Option<NaiveDate>,
    session_time: Option<String>,
    session_window_hours: Option<Decimal>,
    serving_size: Option<i32>,
    service_fee: Option<Decimal>,
    ingredient_cost: Option<Decimal>,
    client_name: Option<String>,
    client_email: Option<String>,
    client_address: Option<String>,
    client_phone: Option<String>,
    grocery_handling: Option<String>,
    client_serving: Option<i32>,
}

fn seed_item(sort: i64, description: &str, amount: Decimal) -> Value {
    json!({ "sort_order": sort, "description": description, "quantity": 1,
            "unit_price": amount, "amount": amount })
}

async fn from_session(
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<(StatusCode, Json<InvoiceDetail>)> {
    let account = t.account.id;
    let not_found = || AppError::bare(StatusCode::NOT_FOUND, "Session not found");
    let session_id = parse_id(&raw_id).ok_or_else(not_found)?;
    let s = sqlx::query_as::<_, SessionForInvoice>(
        "SELECT s.client_id, s.session_date, s.session_time, s.session_window_hours,
                s.serving_size, s.service_fee, s.ingredient_cost,
                c.name AS client_name, c.email AS client_email,
                c.address AS client_address, c.phone AS client_phone,
                c.grocery_handling, c.serving_size AS client_serving
         FROM sessions s LEFT JOIN clients c ON c.id = s.client_id
         WHERE s.id = $1 AND s.account_id = $2
         FOR UPDATE OF s",
    )
    .bind(session_id)
    .bind(account)
    .fetch_optional(&mut *t.tx)
    .await?
    .ok_or_else(not_found)?;
    // One live invoice per session: a repeat (double click, retry) gets the
    // existing one. The row lock above makes concurrent requests take turns.
    let existing: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM invoices
         WHERE session_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND COALESCE(status, '') <> 'void'
         ORDER BY id LIMIT 1",
    )
    .bind(session_id)
    .bind(account)
    .fetch_optional(&mut *t.tx)
    .await?;
    if let Some(id) = existing {
        let inv = invoice_or_404(&mut t.tx, id).await?;
        t.tx.commit().await?;
        return Ok((StatusCode::OK, Json(inv)));
    }
    let dishes: Vec<String> = sqlx::query_scalar(
        "SELECT r.name FROM session_dishes sd JOIN recipes r ON r.id = sd.recipe_id
         WHERE sd.session_id = $1 ORDER BY sd.sort_order, sd.id",
    )
    .bind(session_id)
    .fetch_all(&mut *t.tx)
    .await?;
    let settings = accounts::get_settings(&mut t.tx, account).await?;

    let start = s.session_time.clone().unwrap_or_default();
    let window = s
        .session_window_hours
        .filter(|w| !w.is_zero())
        .unwrap_or(Decimal::new(3, 0));
    let end = if start.is_empty() {
        String::new()
    } else {
        add_hours_to_time(&start, window)
    };
    // Container estimate: one container per portion of each dish
    let serving = s
        .serving_size
        .filter(|n| *n != 0)
        .or(s.client_serving.filter(|n| *n != 0))
        .unwrap_or(4);
    let containers = dishes.len() as i32 * serving;
    // Store trip if the chef shops
    let store_trip = matches!(s.grocery_handling.as_deref(), Some("Chef shops" | "Split"));
    let (today, due) = today_and_due(&mut t.tx, account).await?;
    let fee = s.service_fee.unwrap_or_default();
    let grocery = s.ingredient_cost.unwrap_or_default();
    let totals = compute_totals(fee, grocery, Decimal::ZERO);
    let number = next_invoice_number(&mut t.tx, account).await?;
    let opt = |v: &Option<String>| v.clone().unwrap_or_default();

    let id: i64 = sqlx::query_scalar(
        "INSERT INTO invoices (
           account_id, client_id, session_id, invoice_number, status,
           issue_date, due_date,
           client_name, client_email, client_address, client_phone,
           business_name, chef_name, chef_email, chef_phone,
           session_date_label, recipes_summary,
           session_start_time, session_end_time, total_hours,
           container_count, store_trip, grocery_total, service_fee,
           subtotal, tax_rate, tax_amount, total, updated_at
         ) VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
                   $20,$21,$22,$23,$24,0,$25,$26, now())
         RETURNING id",
    )
    .bind(account)
    .bind(s.client_id)
    .bind(session_id)
    .bind(&number)
    .bind(today)
    .bind(due)
    .bind(opt(&s.client_name))
    .bind(opt(&s.client_email))
    .bind(opt(&s.client_address))
    .bind(opt(&s.client_phone))
    .bind(opt(&settings.business_name))
    .bind(opt(&settings.chef_name))
    .bind(opt(&settings.email))
    .bind(opt(&settings.phone))
    .bind(format_date_label(s.session_date))
    .bind(json!(dishes))
    .bind(&start)
    .bind(&end)
    .bind(window)
    .bind(containers)
    .bind(store_trip)
    .bind(grocery)
    .bind(fee)
    .bind(totals.subtotal)
    .bind(totals.tax_amount)
    .bind(totals.total)
    .fetch_one(&mut *t.tx)
    .await?;

    let mut seed = vec![];
    if fee > Decimal::ZERO {
        seed.push(seed_item(0, "Chef Service", fee));
    }
    if grocery > Decimal::ZERO {
        seed.push(seed_item(1, "Grocery Shopping", grocery));
    }
    save_line_items(&mut t.tx, id, &seed).await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(inv)))
}

#[derive(FromRow)]
struct ClientForInvoice {
    name: String,
    email: Option<String>,
    address: Option<String>,
    phone: Option<String>,
}

async fn from_client(
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<(StatusCode, Json<InvoiceDetail>)> {
    let account = t.account.id;
    let not_found = || AppError::bare(StatusCode::NOT_FOUND, "Client not found");
    let client_id = parse_id(&raw_id).ok_or_else(not_found)?;
    let c = sqlx::query_as::<_, ClientForInvoice>(
        "SELECT name, email, address, phone FROM clients WHERE id = $1 AND account_id = $2",
    )
    .bind(client_id)
    .bind(account)
    .fetch_optional(&mut *t.tx)
    .await?
    .ok_or_else(not_found)?;
    let settings = accounts::get_settings(&mut t.tx, account).await?;
    let (today, due) = today_and_due(&mut t.tx, account).await?;
    let fee = settings.default_service_fee.unwrap_or_default();
    let totals = compute_totals(fee, Decimal::ZERO, Decimal::ZERO);
    let number = next_invoice_number(&mut t.tx, account).await?;
    let opt = |v: &Option<String>| v.clone().unwrap_or_default();

    let id: i64 = sqlx::query_scalar(
        "INSERT INTO invoices (
           account_id, client_id, invoice_number, status,
           issue_date, due_date,
           client_name, client_email, client_address, client_phone,
           business_name, chef_name, chef_email, chef_phone,
           recipes_summary, service_fee,
           subtotal, tax_rate, tax_amount, total, updated_at
         ) VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'[]',$14,$15,0,$16,$17, now())
         RETURNING id",
    )
    .bind(account)
    .bind(client_id)
    .bind(&number)
    .bind(today)
    .bind(due)
    .bind(&c.name)
    .bind(opt(&c.email))
    .bind(opt(&c.address))
    .bind(opt(&c.phone))
    .bind(opt(&settings.business_name))
    .bind(opt(&settings.chef_name))
    .bind(opt(&settings.email))
    .bind(opt(&settings.phone))
    .bind(fee)
    .bind(totals.subtotal)
    .bind(totals.tax_amount)
    .bind(totals.total)
    .fetch_one(&mut *t.tx)
    .await?;
    if fee > Decimal::ZERO {
        save_line_items(&mut t.tx, id, &[seed_item(0, "Chef Service", fee)]).await?;
    }
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(inv)))
}

/// An invoice draft another feature builds (an event quote): its client, its
/// lines (in cents) and what Profit & Loss should count as its cost.
pub(crate) struct NewDraft {
    pub client_id: Option<i64>,
    /// Printed where a session invoice prints its date ("Saturday, June 6, 2026").
    pub date_label: String,
    pub internal_notes: String,
    pub tax_rate: Decimal,
    /// `materials_cost` in dollars (never shown to the client).
    pub materials_cost: Option<Decimal>,
    pub lines: Vec<crate::quotes::QuoteLine>,
}

/// Inserts a draft invoice with the next number, the account's business
/// details and (when given) the client's contact details, and returns its id.
/// Totals come from the line amounts the way [`body_totals`] works them out.
pub(crate) async fn insert_draft(
    conn: &mut PgConnection,
    account: i64,
    draft: NewDraft,
) -> Result<i64, AppError> {
    let client = match draft.client_id {
        Some(id) => sqlx::query_as::<_, ClientForInvoice>(
            "SELECT name, email, address, phone FROM clients WHERE id = $1 AND account_id = $2",
        )
        .bind(id)
        .bind(account)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or_else(|| AppError::validation("Client not found"))
        .map(Some)?,
        None => None,
    };
    let settings = accounts::get_settings(&mut *conn, account).await?;
    let (today, due) = today_and_due(&mut *conn, account).await?;
    let items: Vec<Value> = draft
        .lines
        .iter()
        .enumerate()
        .map(|(i, l)| {
            json!({ "sort_order": i, "description": l.description, "quantity": l.quantity,
                    "unit_price": money::from_cents(l.unit_cents),
                    "amount": money::from_cents(l.amount_cents) })
        })
        .collect();
    let subtotal = money::add_money(&items.iter().map(line_amount).collect::<Vec<_>>());
    let tax_amount = money::pct_of_money(subtotal, draft.tax_rate);
    let total = money::add_money(&[subtotal, tax_amount]);
    let number = next_invoice_number(&mut *conn, account).await?;
    let opt = |v: Option<&String>| v.cloned().unwrap_or_default();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO invoices (
           account_id, client_id, invoice_number, status, issue_date, due_date,
           client_name, client_email, client_address, client_phone,
           business_name, chef_name, chef_email, chef_phone,
           internal_notes, session_date_label, recipes_summary,
           subtotal, tax_rate, tax_amount, total, materials_cost, updated_at
         ) VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'[]',$16,$17,$18,$19,$20, now())
         RETURNING id",
    )
    .bind(account)
    .bind(draft.client_id)
    .bind(&number)
    .bind(today)
    .bind(due)
    .bind(opt(client.as_ref().map(|c| &c.name)))
    .bind(opt(client.as_ref().and_then(|c| c.email.as_ref())))
    .bind(opt(client.as_ref().and_then(|c| c.address.as_ref())))
    .bind(opt(client.as_ref().and_then(|c| c.phone.as_ref())))
    .bind(opt(settings.business_name.as_ref()))
    .bind(opt(settings.chef_name.as_ref()))
    .bind(opt(settings.email.as_ref()))
    .bind(opt(settings.phone.as_ref()))
    .bind(&draft.internal_notes)
    .bind(&draft.date_label)
    .bind(subtotal)
    .bind(draft.tax_rate)
    .bind(tax_amount)
    .bind(total)
    .bind(draft.materials_cost)
    .fetch_one(&mut *conn)
    .await?;
    save_line_items(conn, id, &items).await?;
    Ok(id)
}

#[derive(FromRow)]
struct LockedInvoice {
    status: Option<String>,
    issue_date: Option<NaiveDate>,
    paid_at: Option<DateTime<Utc>>,
    total: Option<Decimal>,
    stripe_session_id: Option<String>,
    service_fee: Option<Decimal>,
    grocery_total: Option<Decimal>,
    tax_rate: Option<Decimal>,
    payment_method: Option<String>,
    payment_note: Option<String>,
}

async fn update(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> BareResult<Json<InvoiceDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let LockedInvoice {
        status: existing_status,
        issue_date: existing_issue_date,
        paid_at: existing_paid,
        total: existing_total,
        stripe_session_id: open_checkout,
        service_fee: existing_fee,
        grocery_total: existing_grocery,
        tax_rate: existing_tax_rate,
        payment_method: existing_method,
        payment_note: existing_note,
    } = sqlx::query_as(
        "SELECT status, issue_date, paid_at, total, stripe_session_id, service_fee, grocery_total,
                tax_rate, payment_method, payment_note
           FROM invoices WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *t.tx)
    .await?;

    let status = body_status(&body)?;
    let materials_cost = body_materials_cost(&body)?;
    // A `line_items` list makes the body the full form; with no `line_items`
    // it is a partial update. Anything else (null, an object) is refused, so
    // it can't wipe the invoice's lines.
    let full_form = match body.get("line_items") {
        None => false,
        Some(Value::Array(_)) => true,
        Some(_) => return Err(AppError::validation("line_items must be a list").into()),
    };
    // paid and void are terminal: the status can't change once reached
    if let (Some(new), Some(old)) = (&status, &existing_status)
        && new != old
        && (old == "paid" || old == "void")
    {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "STATUS_LOCKED",
            format!("Cannot change the status of a {old} invoice"),
        )
        .into());
    }
    let items = line_items(&body);
    let totals = body_totals(&body, &items);
    // A paid or void invoice is a financial record: only the chef's private
    // fields (internal notes, materials cost) may change. A body whose amounts differ is refused; other fields
    // are left as they are.
    if let Some(old @ ("paid" | "void")) = existing_status.as_deref() {
        // When and how it was paid is changed through its own route; here a
        // change would be ignored, so say so. (The invoice as fetched, sent
        // back, carries its method and note unchanged: that's fine.)
        if old == "paid"
            && invoice_payment::asks_to_change(
                &body,
                existing_method.as_deref(),
                existing_note.as_deref(),
            )
        {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                "ALREADY_PAID",
                "This invoice is already paid: change its paid date, method or note with PUT /api/invoices/:id/payment",
            )
            .into());
        }
        if full_form
            && existing_total.map(money::to_cents).unwrap_or(0) != money::to_cents(totals.total)
        {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                "STATUS_LOCKED",
                format!("A {old} invoice can't be changed"),
            )
            .into());
        }
        if body.0.contains_key("internal_notes") {
            sqlx::query(
                "UPDATE invoices SET internal_notes = $1, updated_at = now()
                  WHERE id = $2 AND account_id = $3",
            )
            .bind(body.text_or_empty("internal_notes"))
            .bind(id)
            .bind(t.account.id)
            .execute(&mut *t.tx)
            .await?;
        }
        if let Some(cost) = materials_cost {
            sqlx::query(
                "UPDATE invoices SET materials_cost = $1, updated_at = now()
                  WHERE id = $2 AND account_id = $3",
            )
            .bind(cost)
            .bind(id)
            .bind(t.account.id)
            .execute(&mut *t.tx)
            .await?;
        }
        let inv = invoice_or_404(&mut t.tx, id).await?;
        t.tx.commit().await?;
        return Ok(Json(inv));
    }
    // paid_at: kept when status is absent, set on first "paid" (the body's
    // paid_on, else now, with its method and note), else cleared. (Paid
    // invoices returned above, so "paid" here is always the first.)
    let payment = if status.as_deref() == Some("paid") {
        let issue_date = if full_form || body.has("issue_date") {
            body_date(&body, "issue_date")?
        } else {
            existing_issue_date
        };
        Some(invoice_payment::new_payment(&mut t.tx, t.account.id, &body, issue_date).await?)
    } else {
        None
    };
    let paid_at = match (status.as_deref(), &payment) {
        (None, _) => existing_paid,
        (_, Some(p)) => Some(p.paid_at),
        (Some(_), None) => None,
    };
    let (payment_method, payment_note) = payment.map(|p| (p.method, p.note)).unwrap_or_default();
    // Without `line_items` the body is a partial update (a status change, a
    // new due date): only the fields it carries change and the line items
    // stay. The invoice builder always sends the whole invoice, line items
    // included, and that replaces it as below. On an invoice with line items
    // the totals come from those lines, so a partial `service_fee` or
    // `grocery_total` is saved but doesn't change the totals (`tax_rate`
    // does). If any field is refused, nothing is saved.
    if !full_form {
        let money_field = |k: &str, old: Option<Decimal>| {
            if body.has(k) {
                money_val(body.get(k))
            } else {
                old.unwrap_or_default()
            }
        };
        let totals = if ["service_fee", "grocery_total", "tax_rate"]
            .iter()
            .any(|k| body.has(k))
        {
            Some(
                saved_totals(
                    &mut t.tx,
                    id,
                    money_field("service_fee", existing_fee),
                    money_field("grocery_total", existing_grocery),
                    money_field("tax_rate", existing_tax_rate),
                )
                .await?,
            )
        } else {
            None
        };
        // Same rule as a full update: a new total or settling here closes an
        // open checkout. (Paid and void invoices returned above.)
        let repriced = totals.as_ref().is_some_and(|tot| {
            existing_total.map(money::to_cents).unwrap_or(0) != money::to_cents(tot.total)
        });
        let settled =
            matches!(status.as_deref(), Some("paid" | "void")) && status != existing_status;
        let close_checkout = repriced || settled;

        let mut qb: QueryBuilder<Postgres> =
            QueryBuilder::new("UPDATE invoices SET updated_at = now()");
        if let Some(s) = status {
            qb.push(", status = ").push_bind(s);
            qb.push(", paid_at = ").push_bind(paid_at);
            qb.push(", payment_method = ").push_bind(payment_method);
            qb.push(", payment_note = ").push_bind(payment_note);
        }
        for f in ["issue_date", "due_date"] {
            if body.has(f) {
                qb.push(format!(", {f} = ")).push_bind(body_date(&body, f)?);
            }
        }
        for &f in TEXT_FIELDS {
            if body.has(f) {
                qb.push(format!(", {f} = "))
                    .push_bind(body.text_or_empty(f));
            }
        }
        if body.has("recipes_summary") {
            let summary = match body.get("recipes_summary") {
                Some(Value::Array(a)) => Value::Array(a.clone()),
                _ => json!([]),
            };
            qb.push(", recipes_summary = ").push_bind(summary);
        }
        for f in ["total_hours", "grocery_total", "service_fee", "tax_rate"] {
            if body.has(f) {
                qb.push(format!(", {f} = "))
                    .push_bind(num_or_zero(&body, f));
            }
        }
        if body.has("container_count") {
            qb.push(", container_count = ")
                .push_bind(body.opt_i64("container_count").unwrap_or(0) as i32);
        }
        if body.has("store_trip") {
            qb.push(", store_trip = ")
                .push_bind(body.truthy("store_trip"));
        }
        if let Some(tot) = totals {
            qb.push(", subtotal = ").push_bind(tot.subtotal);
            qb.push(", tax_amount = ").push_bind(tot.tax_amount);
            qb.push(", total = ").push_bind(tot.total);
        }
        if let Some(cost) = materials_cost {
            qb.push(", materials_cost = ").push_bind(cost);
        }
        if close_checkout {
            qb.push(", stripe_session_id = NULL");
        }
        qb.push(" WHERE id = ")
            .push_bind(id)
            .push(" AND account_id = ")
            .push_bind(t.account.id);
        if close_checkout {
            close_open_checkout(&state, open_checkout.as_deref()).await?;
        }
        qb.build().execute(&mut *t.tx).await?;
        let inv = invoice_or_404(&mut t.tx, id).await?;
        t.tx.commit().await?;
        return Ok(Json(inv));
    }
    let recipes_summary = match body.get("recipes_summary") {
        Some(Value::Array(a)) => Value::Array(a.clone()),
        _ => json!([]),
    };
    let text = |k: &str| body.text_or_empty(k);
    // A checkout the client opened charges the total it was opened with: when
    // the total changes, or the chef settles the invoice here, close it. (A
    // paid or void invoice can't be checked out, so there's nothing to close.)
    let payable = !matches!(existing_status.as_deref(), Some("paid" | "void"));
    let repriced =
        existing_total.map(money::to_cents).unwrap_or(0) != money::to_cents(totals.total);
    let settled = matches!(status.as_deref(), Some("paid" | "void")) && status != existing_status;
    let close_checkout = payable && (repriced || settled);
    if close_checkout {
        close_open_checkout(&state, open_checkout.as_deref()).await?;
    }

    sqlx::query(
        "UPDATE invoices SET
           status = $1, issue_date = $2, due_date = $3,
           client_name = $4, client_email = $5, client_address = $6, client_phone = $7,
           business_name = $8, chef_name = $9, chef_email = $10, chef_phone = $11,
           message = $12, internal_notes = $13,
           session_date_label = $14, recipes_summary = $15,
           session_start_time = $16, session_end_time = $17, total_hours = $18,
           container_count = $19, store_trip = $20,
           grocery_total = $21, service_fee = $22,
           subtotal = $23, tax_rate = $24, tax_amount = $25, total = $26,
           paid_at = $27, updated_at = now(),
           stripe_session_id = CASE WHEN $29 THEN NULL ELSE stripe_session_id END,
           materials_cost = CASE WHEN $31 THEN $32 ELSE materials_cost END,
           payment_method = $33, payment_note = $34
         WHERE id = $28 AND account_id = $30",
    )
    .bind(status.or(existing_status))
    .bind(body_date(&body, "issue_date")?)
    .bind(body_date(&body, "due_date")?)
    .bind(text("client_name"))
    .bind(text("client_email"))
    .bind(text("client_address"))
    .bind(text("client_phone"))
    .bind(text("business_name"))
    .bind(text("chef_name"))
    .bind(text("chef_email"))
    .bind(text("chef_phone"))
    .bind(text("message"))
    .bind(text("internal_notes"))
    .bind(text("session_date_label"))
    .bind(recipes_summary)
    .bind(text("session_start_time"))
    .bind(text("session_end_time"))
    .bind(num_or_zero(&body, "total_hours"))
    .bind(body.opt_i64("container_count").unwrap_or(0) as i32)
    .bind(body.truthy("store_trip"))
    .bind(num_or_zero(&body, "grocery_total"))
    .bind(num_or_zero(&body, "service_fee"))
    .bind(totals.subtotal)
    .bind(num_or_zero(&body, "tax_rate"))
    .bind(totals.tax_amount)
    .bind(totals.total)
    .bind(paid_at)
    .bind(id)
    .bind(close_checkout)
    .bind(t.account.id)
    .bind(materials_cost.is_some())
    .bind(materials_cost.flatten())
    .bind(payment_method)
    .bind(payment_note)
    .execute(&mut *t.tx)
    .await?;
    save_line_items(&mut t.tx, id, &items).await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(inv))
}

async fn email_invoice(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Json<EmailSentResponse>> {
    let id = guard(&mut t, &raw_id).await?;
    email::check_limit(&state, t.account.id).await?;
    // One send at a time, and none right after a successful one. Undone if
    // a check below refuses the send (the transaction rolls back).
    if email::unavailable(&state).is_none()
        && let Err(refused) =
            send_claim::claim(&mut t.tx, &state.config, Target::Invoice, id, t.account.id).await?
    {
        return Err(refused.to_app_error(Target::Invoice).into());
    }
    let inv = invoice_or_404(&mut t.tx, id).await?;
    // A paid or void invoice says "amount due": never email it (a stale tab
    // or an old failure banner could otherwise send one).
    if matches!(inv.invoice.status.as_deref(), Some("paid" | "void")) {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "INVOICE_CLOSED",
            "This invoice is paid or void, so it can't be emailed. Download the PDF if the client needs a copy.",
        )
        .into());
    }
    let Some(to) = inv.invoice.client_email.clone().filter(|e| !e.is_empty()) else {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "NO_EMAIL",
            "This invoice has no client email address",
        )
        .into());
    };
    // Rendered here, never taken from the request (see sessions::email_pdf).
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    let account_id = t.account.id;
    // Don't hold the transaction across rendering and SMTP (which may retry).
    t.tx.commit().await?;
    // Rendering, sending and recording the outcome run as a task of their
    // own: a dropped request (the browser closed mid-send) must not leave a
    // sent message unrecorded, or the next click after the claim expires
    // would send it again.
    let sent_to = to.clone();
    let delivery = send_claim::run_to_completion(async move {
        // No transport: fail (and record it) without rendering a PDF nobody gets.
        let sent = if let Some(err) = email::unavailable(&state) {
            Err(err)
        } else {
            let (data, logo) = docs::invoice(&inv, &settings);
            let pdf =
                match pdf::render_blocking(Template::Invoice, data, logo.into_iter().collect()).await {
                    Ok(pdf) => pdf,
                    Err(e) => {
                        send_claim::release(&state.pool, Target::Invoice, id, account_id).await?;
                        return Err(e);
                    }
                };
            email::send_invoice_pdf(
                &state,
                email::InvoiceMail {
                    account_id,
                    client_name: inv.invoice.client_name.as_deref().unwrap_or("there"),
                    client_email: &to,
                    invoice_number: inv.invoice.invoice_number.as_deref(),
                    invoice_total: inv.invoice.total,
                    due_date: inv.invoice.due_date,
                    pdf,
                    business_name: inv.invoice.business_name.as_deref(),
                    pay_url: pay_url(&state, &inv.invoice),
                },
            )
            .await
        };

        // Remember the outcome (see sessions::email_pdf) and clear the claim. A
        // successful send also advances draft → sent, as before.
        let mut tx = begin_tenant(&state.pool, account_id).await?;
        sqlx::query(if sent.is_ok() {
            "UPDATE invoices SET emailed_at = now(), email_failed_at = NULL, email_sending_until = NULL,
                    status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
                    updated_at = CASE WHEN status = 'draft' THEN now() ELSE updated_at END
              WHERE id = $1 AND account_id = $2"
        } else {
            "UPDATE invoices SET email_failed_at = now(), email_sending_until = NULL
              WHERE id = $1 AND account_id = $2"
        })
        .bind(id)
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        sent.map_err(|e| {
            tracing::error!(error = %e, "[invoices] email");
            e.to_app_error("invoice", true)
        })
    })
    .await?;
    Ok(Json(EmailSentResponse {
        success: true,
        sent_to,
        delivery,
    }))
}

/// GET /api/invoices/:id/pdf: the saved invoice, laid out like the preview card.
async fn invoice_pdf(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Response> {
    pdf::check_limit(&state, t.account.id).await?;
    let id = guard(&mut t, &raw_id).await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    t.tx.commit().await?;
    let (data, logo) = docs::invoice(&inv, &settings);
    let bytes = pdf::render_blocking(Template::Invoice, data, logo.into_iter().collect()).await?;
    Ok(pdf::response(bytes, &docs::invoice_filename(&inv)))
}

/// DELETE /api/invoices/:id. Void invoices are soft-deleted.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct InvoiceDeleteResponse {
    #[ts(type = "true")]
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "true")]
    pub soft_deleted: Option<bool>,
}

async fn remove(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Json<InvoiceDeleteResponse>> {
    let id = guard(&mut t, &raw_id).await?;
    let (status, open_checkout): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT status, stripe_session_id FROM invoices WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_one(&mut *t.tx)
            .await?;
    match status.as_deref() {
        // Paid invoices are financial records — never delete.
        Some("paid") => Err(AppError::new(
            StatusCode::CONFLICT,
            "STATUS_LOCKED",
            "Cannot delete a paid invoice — financial records must be retained",
        )
        .into()),
        // DI6: void invoices are soft-deleted so the audit trail is kept.
        Some("void") => {
            sqlx::query(
                "UPDATE invoices SET deleted_at = now(), updated_at = now()
                  WHERE id = $1 AND account_id = $2",
            )
            .bind(id)
            .bind(t.account.id)
            .execute(&mut *t.tx)
            .await?;
            t.tx.commit().await?;
            Ok(Json(InvoiceDeleteResponse {
                success: true,
                soft_deleted: Some(true),
            }))
        }
        // Draft / sent: not paid, hard delete is fine, once the client can't
        // pay it any more. Keep any payment events (a failed card) by
        // detaching them.
        _ => {
            close_open_checkout(&state, open_checkout.as_deref()).await?;
            sqlx::query(
                "UPDATE payment_events SET invoice_id = NULL WHERE invoice_id = $1 AND account_id = $2",
            )
            .bind(id)
            .bind(t.account.id)
            .execute(&mut *t.tx)
            .await?;
            // An event quote it was made from stays, and can make a new one.
            sqlx::query(
                "UPDATE event_quotes SET invoice_id = NULL WHERE invoice_id = $1 AND account_id = $2",
            )
            .bind(id)
            .bind(t.account.id)
            .execute(&mut *t.tx)
            .await?;
            sqlx::query("DELETE FROM invoices WHERE id = $1 AND account_id = $2")
                .bind(id)
                .bind(t.account.id)
                .execute(&mut *t.tx)
                .await?;
            t.tx.commit().await?;
            Ok(Json(InvoiceDeleteResponse {
                success: true,
                soft_deleted: None,
            }))
        }
    }
}

// ── Client invoice link ──────────────────────────────────────────────────────

/// The link a client pays an invoice from, when online payments are on and
/// it's still due.
fn pay_url(state: &AppState, inv: &InvoiceRow) -> Option<String> {
    let due = !matches!(inv.status.as_deref(), Some("paid" | "void"))
        && inv.total.is_some_and(|t| money::to_cents(t) > 0);
    (state.config.payments_mode == crate::config::PaymentsMode::Stripe && due)
        .then(|| client_url(state, inv.id))
}

fn client_url(state: &AppState, id: i64) -> String {
    let token = crate::intake_token::make_invoice_token(&state.config.intake_secret, id);
    format!("{}/invoice/{id}?token={token}", state.config.client_url)
}

// ── GET /api/invoices/:id/client-link — chef ─────────────────────────────────
async fn client_link(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Json<ClientLink>> {
    let id = guard(&mut t, &raw_id).await?;
    t.tx.commit().await?;
    Ok(Json(ClientLink {
        url: client_url(&state, id),
    }))
}

/// GET /api/invoices/:id/public: what a client sees from their invoice link.
/// No internal notes, client contact details or chef fields beyond the
/// business name and how the chef takes payment (already on their booking
/// page).
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ClientInvoiceView {
    #[ts(type = "number")]
    pub id: i64,
    pub invoice_number: Option<String>,
    #[ts(as = "crate::api_types::InvoiceStatus")]
    pub status: Option<String>,
    pub business_name: Option<String>,
    pub client_name: Option<String>,
    #[ts(type = "string | null")]
    pub issue_date: Option<NaiveDate>,
    #[ts(type = "string | null")]
    pub due_date: Option<NaiveDate>,
    pub message: Option<String>,
    #[ts(type = "number")]
    pub subtotal: Option<Decimal>,
    #[ts(type = "number")]
    pub tax_amount: Option<Decimal>,
    #[ts(type = "number")]
    pub total: Option<Decimal>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string | null")]
    pub paid_at: Option<DateTime<Utc>>,
    pub line_items: Vec<ClientInvoiceLine>,
    /// Online payments are on: the page can offer to pay.
    pub can_pay_online: bool,
    /// The chef's "payment methods" setting (free text), so the page can say
    /// how to pay when there's no online payment. `null` when not set.
    pub payment_methods: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ClientInvoiceLine {
    pub description: String,
    #[ts(type = "number")]
    pub quantity: Option<Decimal>,
    #[ts(type = "number")]
    pub unit_price: Option<Decimal>,
    #[ts(type = "number")]
    pub amount: Option<Decimal>,
}

/// The invoice id and its account for a client holding the invoice link.
/// The token is checked before anything is looked up; the account comes from
/// one pre-tenant lookup on the pool (like intake by token), and everything
/// after runs on that account's tenant.
async fn owner_by_token(
    state: &AppState,
    raw_id: &str,
    q: &HashMap<String, String>,
) -> Result<(i64, i64), AppError> {
    let id = parse_id(raw_id).ok_or_else(invoice_not_found)?;
    let token = q.get("token").map(String::as_str).unwrap_or("");
    if token.is_empty() {
        return Err(AppError::bare(
            StatusCode::UNAUTHORIZED,
            "Authentication required",
        ));
    }
    if !crate::intake_token::verify_invoice_token(&state.config.intake_secret, id, token) {
        return Err(AppError::bare(
            StatusCode::FORBIDDEN,
            "Invalid or expired link",
        ));
    }
    let owner: Option<i64> =
        sqlx::query_scalar("SELECT account_id FROM invoices WHERE id = $1 AND deleted_at IS NULL")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
    owner.map(|o| (o, id)).ok_or_else(invoice_not_found)
}

// ── GET /api/invoices/:id/public?token= — client ─────────────────────────────
async fn public_view(
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> BareResult<Json<ClientInvoiceView>> {
    let (owner, id) = owner_by_token(&state, &raw_id, &q).await?;
    let mut tx = begin_tenant(&state.pool, owner).await?;
    let inv = invoice_or_404(&mut tx, id).await?;
    let settings = accounts::get_settings(&mut tx, owner).await?;
    tx.commit().await?;
    let i = inv.invoice;
    Ok(Json(ClientInvoiceView {
        id: i.id,
        invoice_number: i.invoice_number,
        status: i.status,
        business_name: i.business_name,
        client_name: i.client_name,
        issue_date: i.issue_date,
        due_date: i.due_date,
        message: i.message,
        subtotal: i.subtotal,
        tax_amount: i.tax_amount,
        total: i.total,
        paid_at: i.paid_at,
        line_items: inv
            .line_items
            .into_iter()
            .map(|l| ClientInvoiceLine {
                description: l.description,
                quantity: l.quantity,
                unit_price: l.unit_price,
                amount: l.amount,
            })
            .collect(),
        can_pay_online: state.config.payments_mode == crate::config::PaymentsMode::Stripe,
        payment_methods: settings
            .payment_methods
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty()),
    }))
}

#[derive(FromRow)]
struct PayableInvoice {
    status: Option<String>,
    total: Option<Decimal>,
    invoice_number: Option<String>,
    client_email: Option<String>,
    business_name: Option<String>,
    stripe_session_id: Option<String>,
}

/// Expires the Checkout a client opened for this invoice, when the chef
/// changes what it charges (its total, paid, void, deleted): an open one
/// still charges the amount it was opened with. One the client just completed
/// gives 409 ALREADY_PAID while the webhook marks the invoice paid.
async fn close_open_checkout(state: &AppState, session_id: Option<&str>) -> Result<(), AppError> {
    let Some(session_id) = session_id.filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    if state.config.payments_mode != crate::config::PaymentsMode::Stripe {
        return Ok(());
    }
    payments::close_earlier_checkout(state, session_id)
        .await
        .map_err(|e| {
            if e.status == StatusCode::INTERNAL_SERVER_ERROR {
                AppError::new(
                    StatusCode::BAD_GATEWAY,
                    "STRIPE_UNAVAILABLE",
                    "Couldn't reach Stripe to close the client's open payment page, so nothing was saved. Try again in a moment.",
                )
            } else {
                e
            }
        })
}

// ── POST /api/invoices/:id/checkout?token= — client ──────────────────────────
/// Pays the invoice online: a fresh Stripe Checkout session each time (an
/// open earlier one is expired first); the webhook marks it paid.
async fn checkout(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Path(raw_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> BareResult<Response> {
    state
        .limits
        .checkout
        .check(&state.limits_pool, &ip)
        .await
        .map_err(|e| e.with_code())?;
    // The link's token first, like every other route: no token, no answer.
    let (owner, id) = owner_by_token(&state, &raw_id, &q).await?;
    if let Some(off) = payments::payments_disabled(&state) {
        return Ok(off);
    }
    let mut tx = begin_tenant(&state.pool, owner).await?;
    let row = sqlx::query_as::<_, PayableInvoice>(
        "SELECT status, total, invoice_number, client_email, business_name, stripe_session_id
           FROM invoices WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(invoice_not_found)?;
    let PayableInvoice {
        status,
        total,
        invoice_number: number,
        client_email: email,
        business_name: business,
        stripe_session_id: prev,
    } = row;
    if matches!(status.as_deref(), Some("paid" | "void")) {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "INVOICE_SETTLED",
            "This invoice is already paid or cancelled",
        )
        .into());
    }
    let cents = total.map(money::to_cents).unwrap_or(0);
    if cents <= 0 {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "NOTHING_DUE",
            "This invoice has nothing to pay",
        )
        .into());
    }
    if let Some(prev) = prev.as_deref().filter(|s| !s.is_empty()) {
        payments::close_earlier_checkout(&state, prev).await?;
    }
    let label = number
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("#{id}"));
    let token = crate::intake_token::make_invoice_token(&state.config.intake_secret, id);
    let session = stripe::create_checkout_session(
        &state,
        stripe::CheckoutRequest {
            product_name: format!("Invoice {label}"),
            description: match business.filter(|b| !b.is_empty()) {
                Some(b) => format!("Payment to {b}"),
                None => format!("Payment for invoice {label}"),
            },
            amount_cents: cents,
            customer_email: email.as_deref(),
            metadata: vec![
                ("account_id", owner.to_string()),
                ("invoice_id", id.to_string()),
            ],
            return_path: format!("/invoice/{id}?token={token}"),
        },
    )
    .await
    .map_err(payments::stripe_error)?;
    sqlx::query("UPDATE invoices SET stripe_session_id = $1 WHERE id = $2 AND account_id = $3")
        .bind(&session.id)
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "checkout_url": session.url, "session_id": session.id })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_labels_and_end_times() {
        assert_eq!(
            format_date_label(NaiveDate::from_ymd_opt(2026, 3, 15)),
            "Sunday, March 15, 2026"
        );
        assert_eq!(format_date_label(None), "");
        assert_eq!(add_hours_to_time("09:00", Decimal::new(35, 1)), "12:30");
        assert_eq!(add_hours_to_time("22:30", Decimal::new(3, 0)), "01:30");
        assert_eq!(add_hours_to_time("9am", Decimal::new(3, 0)), "");
    }

    #[test]
    fn prefix_and_numbering_helpers() {
        let s = Settings {
            invoice_prefix: Some("bk-1!".into()),
            ..Settings::default()
        };
        assert_eq!(invoice_prefix(&s), "BK1");
        assert_eq!(invoice_prefix(&Settings::default()), "INV");
        assert_eq!(sqlite_int("0042"), 42);
        assert_eq!(sqlite_int("abc"), 0);
    }

    #[test]
    fn totals_use_cents() {
        let t = compute_totals(
            Decimal::new(10010, 2),
            Decimal::new(2005, 2),
            Decimal::new(825, 2),
        );
        assert_eq!(t.subtotal, Decimal::new(12015, 2));
        assert_eq!(t.tax_amount, Decimal::new(991, 2));
        assert_eq!(t.total, Decimal::new(13006, 2));
    }

    /// The invoice editor previews totals with `invoiceTotals` in
    /// client/src/utils/money.ts; these are the same cases as its test, so the
    /// preview and the saved invoice can't drift apart silently.
    #[test]
    fn totals_match_the_client() {
        let cases: &[(Vec<Value>, Value, i64, i64, i64)] = &[
            (vec![json!(0.5), json!(0.5)], json!(9.5), 100, 10, 110),
            (vec![json!(2)], json!(7.25), 200, 15, 215),
            (vec![json!(4)], json!(8.875), 400, 36, 436),
            (
                vec![json!(1.5 * 0.33), json!(1.5 * 0.33)],
                json!(0),
                100,
                0,
                100,
            ),
            (
                vec![json!(100), json!(25.5), json!("19.99")],
                json!("8.25"),
                14549,
                1200,
                15749,
            ),
            (vec![json!(50)], json!(""), 5000, 0, 5000),
            (vec![json!(3.0 * 19.99)], json!(0), 5997, 0, 5997),
            (vec![json!(-10), json!(30)], json!(5), 2000, 100, 2100),
            (vec![json!(100)], json!("1e1"), 10000, 100, 10100),
        ];
        for (amounts, rate, sub, tax, total) in cases {
            let body = JsonBody(
                json!({ "tax_rate": rate })
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
            );
            let lines: Vec<Value> = amounts.iter().map(|a| json!({ "amount": a })).collect();
            let t = body_totals(&body, &lines);
            let case = format!("{amounts:?} at {rate}%");
            assert_eq!(money::to_cents(t.subtotal), *sub, "subtotal of {case}");
            assert_eq!(money::to_cents(t.tax_amount), *tax, "tax of {case}");
            assert_eq!(money::to_cents(t.total), *total, "total of {case}");
        }
        assert_eq!(
            money::to_cents(line_amount(&json!({ "amount": 1.005 }))),
            101
        );
        assert_eq!(
            money::to_cents(line_amount(&json!({ "amount": 0.495 }))),
            50
        );
    }
}
