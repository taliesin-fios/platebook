// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/routes/payments.js` + `server/services/paymentService.js`.
//!
//! Behaviour follows `PAYMENTS_MODE`:
//!   disabled — status display only; checkout returns 503
//!   manual   — chef records payments offline via /manual/action (default)
//!   stripe   — online checkout + webhook (`stripe.rs`)
//!   paypal / square — reserved (503)
//!
//! GET  /api/payments/mode
//! GET  /api/payments/status/:intake_id
//! POST /api/payments/checkout
//! POST /api/payments/webhook   (public; raw body, Stripe signature)
//! POST /api/payments/manual/action

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{FromRow, Postgres, QueryBuilder};
use ts_rs::TS;

use crate::accounts;
use crate::config::PaymentsMode;
use crate::db::{Tenant, begin_tenant};
use crate::error::{AppError, BareResult, is_unique_violation};
use crate::js;
use crate::models::IntakeRow;
use crate::routes::{JsonBody, body_id, parse_id};
use crate::state::AppState;
use crate::stripe;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/mode", get(mode))
        .route("/status/{intake_id}", get(status))
        .route("/checkout", post(checkout))
        .route("/webhook", post(webhook))
        .route("/manual/action", post(manual_action))
}

/// Every payment_status value: manual statuses first, then legacy Stripe ones
/// (kept for existing rows). Order matters to the client's pickers.
const PAYMENT_STATUSES: &[(&str, &str, &str, &str)] = &[
    ("not_requested", "Not Requested", "gray", "manual"),
    ("deposit_requested", "Deposit Requested", "amber", "manual"),
    ("invoice_sent", "Invoice Sent", "blue", "manual"),
    ("payment_pending", "Payment Pending", "amber", "manual"),
    ("paid_offline", "Paid (Offline)", "green", "manual"),
    ("waived", "Waived", "purple", "manual"),
    ("unpaid", "Unpaid", "gray", "legacy"),
    ("pending", "Pending", "amber", "legacy"),
    ("paid", "✓ Paid", "green", "legacy"),
    ("refunded", "Refunded", "gray", "legacy"),
    ("failed", "Failed", "red", "legacy"),
];

pub struct ManualAction {
    pub name: &'static str,
    pub payment_status: &'static str,
    pub intake_status: Option<&'static str>,
    pub label: &'static str,
}

/// Manual admin actions and the state each produces.
pub const MANUAL_ACTIONS: &[ManualAction] = &[
    ManualAction {
        name: "request_deposit",
        payment_status: "deposit_requested",
        intake_status: None,
        label: "Request Deposit",
    },
    ManualAction {
        name: "mark_invoice_sent",
        payment_status: "invoice_sent",
        intake_status: None,
        label: "Mark Invoice Sent",
    },
    ManualAction {
        name: "mark_pending",
        payment_status: "payment_pending",
        intake_status: None,
        label: "Mark Payment Pending",
    },
    ManualAction {
        name: "mark_paid_offline",
        payment_status: "paid_offline",
        intake_status: Some("deposit_paid"),
        label: "Mark Deposit Paid",
    },
    ManualAction {
        name: "waive",
        payment_status: "waived",
        intake_status: None,
        label: "Waive Deposit",
    },
    ManualAction {
        name: "reset",
        payment_status: "not_requested",
        intake_status: None,
        label: "Reset / Clear",
    },
];

fn statuses_json() -> Value {
    Value::Object(
        PAYMENT_STATUSES
            .iter()
            .map(|(k, label, color, group)| {
                (
                    k.to_string(),
                    json!({ "label": label, "color": color, "group": group }),
                )
            })
            .collect(),
    )
}

fn actions_json() -> Value {
    Value::Object(
        MANUAL_ACTIONS
            .iter()
            .map(|a| {
                (
                    a.name.to_string(),
                    json!({ "payment_status": a.payment_status,
                            "intake_status": a.intake_status,
                            "label": a.label }),
                )
            })
            .collect(),
    )
}

async fn mode(State(state): State<AppState>) -> Json<Value> {
    let mode = state.config.payments_mode;
    Json(json!({
        "mode": mode.as_str(),
        "online_enabled": mode == PaymentsMode::Stripe,
        "statuses": statuses_json(),
        "actions": actions_json(),
    }))
}

/// GET /api/payments/status/:intake_id.
#[derive(Debug, Serialize, FromRow, TS)]
#[ts(export)]
pub struct PaymentStatusResponse {
    #[ts(type = "number")]
    pub id: i64,
    pub name: String,
    #[ts(as = "crate::api_types::IntakeStatus")]
    pub status: Option<String>,
    #[ts(as = "crate::api_types::PaymentStatus")]
    pub payment_status: Option<String>,
    pub payment_notes: Option<String>,
    #[ts(type = "number | null")]
    pub booking_fee_amount: Option<Decimal>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string | null")]
    pub booking_fee_paid_at: Option<DateTime<Utc>>,
    #[sqlx(skip)]
    #[ts(type = "string")]
    pub mode: &'static str,
}

fn intake_not_found() -> AppError {
    AppError::bare(StatusCode::NOT_FOUND, "Intake not found")
}

async fn status(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Json<PaymentStatusResponse>> {
    let id = parse_id(&raw_id).ok_or_else(intake_not_found)?;
    let row = sqlx::query_as::<_, PaymentStatusResponse>(
        "SELECT id, name, status, payment_status, payment_notes,
                booking_fee_amount, booking_fee_paid_at
         FROM client_intakes WHERE id = $1 AND account_id = $2",
    )
    .bind(id)
    .bind(t.account.id)
    .fetch_optional(&mut *t.tx)
    .await?
    .ok_or_else(intake_not_found)?;
    t.tx.commit().await?;
    Ok(Json(PaymentStatusResponse {
        mode: state.config.payments_mode.as_str(),
        ..row
    }))
}

/// 503 when online payments are off, or `None`.
pub(crate) fn payments_disabled(state: &AppState) -> Option<Response> {
    let mode = state.config.payments_mode;
    (mode != PaymentsMode::Stripe).then(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "Online payments are not enabled.",
                "detail": format!("Current mode: \"{}\". Set PAYMENTS_MODE=stripe and add Stripe API keys to enable online checkout.", mode.as_str()),
                "mode": mode.as_str(),
                "code": "PAYMENTS_DISABLED",
            })),
        )
            .into_response()
    })
}

/// POST /api/payments/checkout { intake_id } — the owning chef.
async fn checkout(
    State(state): State<AppState>,
    t: Tenant,
    body: JsonBody,
) -> BareResult<Response> {
    if let Some(off) = payments_disabled(&state) {
        return Ok(off);
    }
    let account = t.account.id;
    if !body.truthy("intake_id") {
        return Err(AppError::bare(StatusCode::BAD_REQUEST, "intake_id is required").into());
    }
    let id = body_id(body.get("intake_id")).ok_or_else(intake_not_found)?;
    // start_checkout opens its own tenant transaction.
    drop(t);
    start_checkout(&state, account, id).await
}

pub(crate) fn stripe_error(e: stripe::StripeError) -> AppError {
    tracing::error!(error = %e, "[stripe] checkout");
    AppError::internal_bare(e)
}

/// Whether an intake's stored Checkout may still be payable or paid without
/// us knowing. Once a Stripe payment has been recorded (`paid`, or `refunded`
/// after it), that checkout is `complete` for good and is not news: closing
/// it would only answer 409 forever.
fn checkout_may_be_unrecorded(payment_status: Option<&str>) -> bool {
    !matches!(payment_status, Some("paid" | "refunded"))
}

/// Before opening a new Checkout for something, deal with the one opened
/// earlier: still `open` → expire it, so only the newest can be paid;
/// `complete` → 409, it was paid and the webhook is on its way.
pub(crate) async fn close_earlier_checkout(state: &AppState, prev: &str) -> Result<(), AppError> {
    let earlier = stripe::retrieve_checkout_session(state, prev)
        .await
        .map_err(stripe_error)?;
    match earlier.status.as_deref() {
        Some("complete") => Err(AppError::new(
            StatusCode::CONFLICT,
            "ALREADY_PAID",
            "This has just been paid. It can take a minute to show.",
        )),
        Some("open") => {
            stripe::expire_checkout_session(state, prev)
                .await
                .map_err(stripe_error)?;
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Opens a Stripe Checkout session for an intake's booking deposit and
/// returns `{ checkout_url, session_id }`. Used by the chef's
/// POST /api/payments/checkout and the client's POST /api/intake/:id/checkout
/// (edit token). A checkout started earlier and still open is expired first,
/// so only the newest one can be paid; one already paid gives 409 while the
/// webhook catches up.
pub async fn start_checkout(state: &AppState, account: i64, id: i64) -> BareResult<Response> {
    if let Some(off) = payments_disabled(state) {
        return Ok(off);
    }
    let mut tx = begin_tenant(&state.pool, account).await?;
    let intake = sqlx::query_as::<_, IntakeRow>(
        "SELECT * FROM client_intakes
          WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(id)
    .bind(account)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(intake_not_found)?;
    if matches!(
        intake.payment_status.as_deref(),
        Some("paid" | "paid_offline" | "waived")
    ) {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "DEPOSIT_SETTLED",
            "The booking deposit for this intake is already paid or waived",
        )
        .into());
    }
    let settings = accounts::get_settings(&mut tx, account).await?;
    // An explicit 0 means "no deposit"; BOOKING_FEE_CENTS applies only when unset.
    let fee_cents = settings
        .deposit_cents
        .unwrap_or(state.config.booking_fee_cents);
    if fee_cents <= 0 {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "NO_DEPOSIT",
            "This chef does not take a booking deposit",
        )
        .into());
    }

    // Any checkout we started earlier may still be payable (after a declined
    // card Stripe keeps it open for another try): close it so only the new
    // one can be paid, or answer 409 if it was paid already.
    if let Some(prev) = intake
        .stripe_session_id
        .as_deref()
        .filter(|s| !s.is_empty())
        && checkout_may_be_unrecorded(intake.payment_status.as_deref())
    {
        close_earlier_checkout(state, prev).await?;
    }

    let token = crate::intake_token::make_token(&state.config.intake_secret, id);
    let session = stripe::create_checkout_session(
        state,
        stripe::CheckoutRequest {
            product_name: "Booking Fee".into(),
            description: format!(
                "Holds your spot for {}. Non-refundable if cancelled within {} hours.",
                intake.name,
                settings.cancellation_hours.unwrap_or(48)
            ),
            amount_cents: fee_cents,
            customer_email: intake.email.as_deref(),
            metadata: vec![
                ("account_id", account.to_string()),
                ("intake_id", id.to_string()),
                ("client_name", intake.name.clone()),
            ],
            return_path: format!("/intake/{id}?token={token}"),
        },
    )
    .await
    .map_err(stripe_error)?;

    sqlx::query(
        "UPDATE client_intakes
         SET stripe_session_id = $1, payment_status = 'payment_pending',
             status = 'deposit_pending', booking_fee_amount = $2, updated_at = now()
         WHERE id = $3 AND account_id = $4",
    )
    .bind(&session.id)
    .bind(crate::money::from_cents(fee_cents))
    .bind(id)
    .bind(account)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "checkout_url": session.url, "session_id": session.id })).into_response())
}

fn text(status: StatusCode, body: String) -> Response {
    (status, body).into_response()
}

/// POST /api/payments/webhook — public; the Stripe signature is the auth.
async fn webhook(State(state): State<AppState>, headers: HeaderMap, raw: Bytes) -> Response {
    let mode = state.config.payments_mode;
    if mode != PaymentsMode::Stripe {
        // Acknowledge so Stripe doesn't retry-storm a server not in stripe mode.
        return Json(json!({
            "received": true,
            "skipped": format!("payments mode is \"{}\"", mode.as_str()),
        }))
        .into_response();
    }
    let Some(secret) = state.config.stripe_webhook_secret.as_deref() else {
        tracing::error!("[stripe] STRIPE_WEBHOOK_SECRET not set — cannot verify webhook signature");
        return text(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Webhook secret not configured".into(),
        );
    };
    let sig = headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok());
    if let Err(e) = stripe::verify_signature(&raw, sig, secret, Utc::now().timestamp()) {
        tracing::warn!(error = %e, "[stripe] Webhook signature verification failed");
        return text(StatusCode::BAD_REQUEST, format!("Webhook Error: {e}"));
    }
    let event: Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return text(StatusCode::BAD_REQUEST, format!("Webhook Error: {e}")),
    };
    match handle_event(&state, &event).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => {
            tracing::error!(error = %e, "[stripe] Webhook handler error");
            AppError::internal_bare(e).into_response()
        }
    }
}

async fn handle_event(state: &AppState, event: &Value) -> Result<Value, sqlx::Error> {
    let event_id = event.get("id").and_then(Value::as_str).unwrap_or_default();
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let object = &event["data"]["object"];

    // Idempotency: skip already-processed events
    let seen: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM payment_events WHERE stripe_event_id = $1)",
    )
    .bind(event_id)
    .fetch_one(&state.pool)
    .await?;
    if seen {
        return Ok(json!({ "received": true, "skipped": "already processed" }));
    }

    // An invoice payment names its invoice; a deposit names its intake.
    if let Some(invoice_id) = object["metadata"].get("invoice_id").and_then(js::integer) {
        return handle_invoice_event(state, event, invoice_id).await;
    }

    // The tenant comes from the intake named in the metadata.
    let intake_id = object["metadata"].get("intake_id").and_then(js::integer);
    let owner: Option<i64> = match intake_id {
        Some(id) => {
            sqlx::query_scalar("SELECT account_id FROM client_intakes WHERE id = $1")
                .bind(id)
                .fetch_optional(&state.pool)
                .await?
        }
        None => None,
    };
    let Some(owner) = owner else {
        // payment_events.account_id is NOT NULL: an event that names no known
        // intake has no tenant to log under.
        tracing::warn!(
            event_id,
            event_type,
            "[stripe] event has no known intake; not logged"
        );
        return Ok(json!({ "received": true }));
    };
    let intake_id = intake_id.unwrap_or_default();

    // Status update + audit insert atomically (DI4)
    let mut tx = begin_tenant(&state.pool, owner).await?;
    match event_type {
        "checkout.session.completed" => {
            sqlx::query(
                // A payment for a deleted intake restores it: money is never hidden.
                "UPDATE client_intakes
                 SET payment_status = 'paid', status = 'deposit_paid',
                     stripe_payment_intent = $1, booking_fee_paid_at = now(), updated_at = now(),
                     deleted_at = NULL
                 WHERE id = $2",
            )
            .bind(object.get("payment_intent").and_then(Value::as_str))
            .bind(intake_id)
            .execute(&mut *tx)
            .await?;
            tracing::info!(intake_id, "[stripe] Booking fee paid");
        }
        "payment_intent.payment_failed" => {
            sqlx::query(
                // Stripe doesn't promise event order: a declined attempt
                // reported after (or retried after) a successful one, or after
                // the chef settled the deposit by hand, must not undo it.
                "UPDATE client_intakes SET payment_status = 'failed', status = 'submitted',
                     updated_at = now()
                 WHERE id = $1 AND account_id = $2
                   AND COALESCE(payment_status, '') <> ALL (ARRAY['paid', 'paid_offline', 'waived', 'refunded'])",
            )
            .bind(intake_id)
            .bind(owner)
            .execute(&mut *tx)
            .await?;
            tracing::info!(intake_id, "[stripe] Payment failed");
        }
        "charge.refunded" => {
            sqlx::query(
                // Only a deposit paid through Stripe can be refunded there: a
                // refund of an older checkout must not overwrite a newer
                // pending one, or a deposit settled by hand.
                "UPDATE client_intakes SET payment_status = 'refunded', updated_at = now()
                 WHERE id = $1 AND account_id = $2 AND payment_status = 'paid'",
            )
            .bind(intake_id)
            .bind(owner)
            .execute(&mut *tx)
            .await?;
        }
        _ => {}
    }
    let logged = log_event(&mut tx, owner, Some(intake_id), None, event).await?;
    if !logged {
        return Ok(json!({ "received": true, "skipped": "already processed" }));
    }
    tx.commit().await?;
    Ok(json!({ "received": true }))
}

/// An invoice's Checkout events: a completed one marks the invoice paid.
async fn handle_invoice_event(
    state: &AppState,
    event: &Value,
    invoice_id: i64,
) -> Result<Value, sqlx::Error> {
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let owner: Option<i64> = sqlx::query_scalar("SELECT account_id FROM invoices WHERE id = $1")
        .bind(invoice_id)
        .fetch_optional(&state.pool)
        .await?;
    let Some(owner) = owner else {
        tracing::warn!(
            invoice_id,
            event_type,
            "[stripe] event names no known invoice; not logged"
        );
        return Ok(json!({ "received": true }));
    };
    let mut tx = begin_tenant(&state.pool, owner).await?;
    if event_type == "checkout.session.completed" {
        let marked = sqlx::query(
            "UPDATE invoices SET status = 'paid', paid_at = now(), payment_method = 'stripe',
                    updated_at = now()
              WHERE id = $1 AND status IN ('draft', 'sent') AND deleted_at IS NULL",
        )
        .bind(invoice_id)
        .execute(&mut *tx)
        .await?;
        if marked.rows_affected() == 0 {
            tracing::warn!(
                invoice_id,
                "[stripe] payment for an invoice that is already paid or void; refund it in Stripe if it shouldn't stand"
            );
        } else {
            tracing::info!(invoice_id, "[stripe] Invoice paid");
        }
    }
    if !log_event(&mut tx, owner, None, Some(invoice_id), event).await? {
        return Ok(json!({ "received": true, "skipped": "already processed" }));
    }
    tx.commit().await?;
    Ok(json!({ "received": true }))
}

/// Appends a Stripe event to payment_events (the audit log). False when a
/// concurrent delivery of the same event already logged it.
async fn log_event(
    tx: &mut crate::db::Tx,
    owner: i64,
    intake_id: Option<i64>,
    invoice_id: Option<i64>,
    event: &Value,
) -> Result<bool, sqlx::Error> {
    let object = &event["data"]["object"];
    let amount = object
        .get("amount_total")
        .filter(|v| js::truthy(v))
        .and_then(Value::as_i64)
        .map(crate::money::from_cents);
    let status = object
        .get("payment_status")
        .filter(|v| js::truthy(v))
        .or_else(|| object.get("status").filter(|v| js::truthy(v)))
        .map(js::string);
    let inserted = sqlx::query(
        "INSERT INTO payment_events
           (account_id, intake_id, invoice_id, event_type, stripe_event_id, amount, status, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(owner)
    .bind(intake_id)
    .bind(invoice_id)
    .bind(event.get("type").and_then(Value::as_str).unwrap_or_default())
    .bind(event.get("id").and_then(Value::as_str).unwrap_or_default())
    .bind(amount)
    .bind(status)
    .bind(event)
    .execute(&mut **tx)
    .await;
    match inserted {
        Ok(_) => Ok(true),
        Err(e) if is_unique_violation(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

async fn manual_action(
    State(state): State<AppState>,
    mut t: Tenant,
    body: JsonBody,
) -> BareResult<Json<IntakeRow>> {
    let account = t.account.id;
    if !body.truthy("intake_id") {
        return Err(AppError::bare(StatusCode::BAD_REQUEST, "intake_id is required").into());
    }
    let action_name = match body.get("action") {
        None => "undefined".to_string(),
        Some(v) => js::string(v),
    };
    let Some(action) = MANUAL_ACTIONS.iter().find(|a| a.name == action_name) else {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "INVALID_ACTION",
            format!("Unknown action \"{action_name}\""),
        )
        .with(
            "valid_actions",
            MANUAL_ACTIONS.iter().map(|a| a.name).collect::<Vec<_>>(),
        )
        .into());
    };
    let id = body_id(body.get("intake_id")).ok_or_else(intake_not_found)?;
    // FOR UPDATE: a checkout the client starts meanwhile waits for this
    // action, so the session closed below is the one being cleared.
    let found: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT stripe_session_id, payment_status FROM client_intakes
          WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(id)
    .bind(account)
    .fetch_optional(&mut *t.tx)
    .await?;
    let Some((stripe_session, payment_status)) = found else {
        return Err(intake_not_found().into());
    };
    // Settling (or clearing) the deposit by hand closes the client's Stripe
    // checkout first, so they can't pay it on top; one already paid gives
    // 409 ALREADY_PAID instead of hiding that payment.
    let settles = matches!(action.name, "mark_paid_offline" | "waive" | "reset");
    let open_checkout = stripe_session.as_deref().filter(|s| !s.is_empty());
    if settles
        && state.config.payments_mode == PaymentsMode::Stripe
        && checkout_may_be_unrecorded(payment_status.as_deref())
        && let Some(prev) = open_checkout
    {
        close_earlier_checkout(&state, prev).await?;
    }

    let mut qb: QueryBuilder<Postgres> =
        QueryBuilder::new("UPDATE client_intakes SET updated_at = now(), payment_status = ");
    qb.push_bind(action.payment_status);
    // Overwrite payment notes when provided
    if let Some(n) = body.get("notes").filter(|v| !v.is_null()) {
        let notes = js::string(n).trim().to_string();
        qb.push(", payment_notes = ")
            .push_bind((!notes.is_empty()).then_some(notes));
    }
    // Record the deposit amount if provided — it must be a positive number
    let amount = match body.get("amount").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => {
            let n = js::number(v);
            if !n.is_finite() || n <= 0.0 {
                return Err(AppError::validation("amount must be a positive number").into());
            }
            js::decimal(n)
        }
    };
    if let Some(a) = amount {
        qb.push(", booking_fee_amount = ").push_bind(a);
    }
    if let Some(s) = action.intake_status {
        qb.push(", status = ").push_bind(s);
    }
    if action.name == "mark_paid_offline" {
        qb.push(", booking_fee_paid_at = now()");
    }
    if action.name == "reset" {
        qb.push(", booking_fee_paid_at = NULL");
    }
    if settles {
        qb.push(", stripe_session_id = NULL");
    }
    qb.push(" WHERE id = ")
        .push_bind(id)
        .push(" AND account_id = ")
        .push_bind(account);
    qb.build().execute(&mut *t.tx).await?;

    // Audit trail. Non-fatal: a failure is logged and rolled back to a savepoint.
    let mut sp = sqlx::Acquire::begin(&mut *t.tx).await?;
    let audit = sqlx::query(
        "INSERT INTO payment_events (account_id, intake_id, event_type, amount, status)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(account)
    .bind(id)
    .bind(format!("manual.{}", action.name))
    .bind(amount)
    .bind(action.payment_status)
    .execute(&mut *sp)
    .await;
    match audit {
        Ok(_) => sp.commit().await?,
        Err(e) => {
            tracing::error!(error = %e, "[payments] audit log insert failed");
            sp.rollback().await?;
        }
    }

    let updated = sqlx::query_as::<_, IntakeRow>("SELECT * FROM client_intakes WHERE id = $1")
        .bind(id)
        .fetch_one(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(updated))
}
