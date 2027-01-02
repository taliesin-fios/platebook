// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! When and how an invoice was paid.
//!
//! Marking an invoice paid (PUT /api/invoices/:id with `status: "paid"`, or
//! creating one as paid) takes three optional fields:
//! - `paid_on`: the day the money came in, `YYYY-MM-DD` on the account's
//!   clock (`accounts::local_clock`). Not after the account's today, not
//!   before 2000 and not more than a year before the invoice's issue date.
//!   Left out (or today): the moment it's marked, as before.
//! - `payment_method`: one of [`PaymentMethod`]'s keys but `stripe`, which
//!   only the Stripe webhook records. Left out: not recorded.
//! - `payment_note`: one line of at most [`MAX_PAYMENT_NOTE_LEN`] characters.
//!
//! PUT /api/invoices/:id/payment changes them on an invoice that is already
//! paid, unless it was paid online through Stripe (Stripe's record is the
//! payment). Each field that is sent changes; the others stay. It also adds
//! the date to an invoice marked paid before dates were recorded on every
//! path (one created as paid had no `paid_at`, so Profit & Loss and the
//! export left it out). PUT /api/invoices/:id refuses these fields on an
//! invoice that is already paid (`409 ALREADY_PAID`).
//!
//! A past `paid_on` is stored as `paid_at` = noon of that day in the account's
//! time zone. Noon is never skipped or repeated by a daylight-saving change
//! (those happen at night), so `(paid_at AT TIME ZONE tz)::date`, which
//! Profit & Loss and the accountant export use, always gives back `paid_on`.

use axum::Json;
use axum::extract::Path;
use axum::http::StatusCode;
use chrono::{DateTime, Datelike, Duration, NaiveDate, Utc};
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use ts_rs::TS;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, BareResult};
use crate::routes::JsonBody;
use crate::routes::costs::one_line;
use crate::routes::invoices::{InvoiceDetail, guard, invoice_or_404};

/// `invoices.payment_method`. The labels are the app's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(export, rename_all = "snake_case")]
pub enum PaymentMethod {
    Cash,
    Check,
    /// A card the chef took outside the app (a card reader, a payment link).
    Card,
    BankTransfer,
    Venmo,
    Zelle,
    Paypal,
    CashApp,
    Other,
    /// Paid online through the app's Stripe checkout: set only by the webhook.
    Stripe,
}

impl PaymentMethod {
    pub const ALL: [Self; 10] = [
        Self::Cash,
        Self::Check,
        Self::Card,
        Self::BankTransfer,
        Self::Venmo,
        Self::Zelle,
        Self::Paypal,
        Self::CashApp,
        Self::Other,
        Self::Stripe,
    ];

    /// The stored key.
    pub fn key(self) -> &'static str {
        match self {
            Self::Cash => "cash",
            Self::Check => "check",
            Self::Card => "card",
            Self::BankTransfer => "bank_transfer",
            Self::Venmo => "venmo",
            Self::Zelle => "zelle",
            Self::Paypal => "paypal",
            Self::CashApp => "cash_app",
            Self::Other => "other",
            Self::Stripe => "stripe",
        }
    }

    /// What the export calls it (the client has the same labels).
    pub fn label(self) -> &'static str {
        match self {
            Self::Cash => "Cash",
            Self::Check => "Check",
            Self::Card => "Card",
            Self::BankTransfer => "Bank transfer",
            Self::Venmo => "Venmo",
            Self::Zelle => "Zelle",
            Self::Paypal => "PayPal",
            Self::CashApp => "Cash App",
            Self::Other => "Other",
            Self::Stripe => "Online (Stripe)",
        }
    }

    pub fn parse(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.key() == key)
    }
}

/// Longest payment note, in characters (the column's CHECK says the same).
pub const MAX_PAYMENT_NOTE_LEN: usize = 200;

/// Whether invoice `i` was paid online through Stripe: its recorded method,
/// else (invoices paid before methods were recorded) a completed Stripe
/// checkout logged at or before it was marked paid. One that came after a
/// hand-marked payment doesn't make it an online payment, and [`update`]
/// records "other" on such an invoice when its payment is edited without a
/// method, so a later paid date can't take that checkout in.
pub const PAID_ONLINE_SQL: &str = "CASE WHEN i.payment_method IS NOT NULL
             THEN i.payment_method = 'stripe'
             ELSE EXISTS (SELECT 1 FROM payment_events pe
                           WHERE pe.account_id = i.account_id AND pe.invoice_id = i.id
                             AND pe.event_type = 'checkout.session.completed'
                             AND pe.created_at <= i.paid_at)
           END";

fn invalid(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::new(StatusCode::BAD_REQUEST, code, message)
}

/// The payment fields of a body. `None`: the field wasn't sent.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct PaymentFields {
    pub paid_on: Option<NaiveDate>,
    /// `Some(None)`: sent as null or "" (not recorded).
    pub method: Option<Option<PaymentMethod>>,
    /// `Some(None)`: sent as null, or as text that is empty on one line.
    pub note: Option<Option<String>>,
}

impl PaymentFields {
    pub fn is_empty(&self) -> bool {
        self.paid_on.is_none() && self.method.is_none() && self.note.is_none()
    }
}

/// Reads `paid_on`, `payment_method` and `payment_note`; checks their form
/// (the dates against the calendar come in [`check_paid_on`]).
/// `400 INVALID_PAID_ON`, `INVALID_PAYMENT_METHOD` or `INVALID_PAYMENT_NOTE`.
pub fn parse_fields(body: &JsonBody) -> Result<PaymentFields, AppError> {
    let paid_on = match body.get("paid_on") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) => {
            let s = s.trim();
            let day = (s.len() == 10)
                .then(|| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
                .flatten()
                .ok_or_else(|| invalid("INVALID_PAID_ON", "paid_on must be a date (YYYY-MM-DD)"))?;
            Some(day)
        }
        Some(_) => {
            return Err(invalid(
                "INVALID_PAID_ON",
                "paid_on must be a date (YYYY-MM-DD)",
            ));
        }
    };
    let method = match body.get("payment_method") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if s.trim().is_empty() => Some(None),
        Some(Value::String(s)) => match PaymentMethod::parse(s.trim()) {
            Some(PaymentMethod::Stripe) => {
                return Err(invalid(
                    "INVALID_PAYMENT_METHOD",
                    "Online (Stripe) is recorded only when the client pays online",
                ));
            }
            Some(m) => Some(Some(m)),
            None => return Err(method_list_error()),
        },
        Some(_) => return Err(method_list_error()),
    };
    let note = match body.get("payment_note") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let line = one_line(s);
            if line.chars().count() > MAX_PAYMENT_NOTE_LEN {
                return Err(invalid(
                    "INVALID_PAYMENT_NOTE",
                    format!("payment_note can be at most {MAX_PAYMENT_NOTE_LEN} characters"),
                ));
            }
            Some((!line.is_empty()).then_some(line))
        }
        Some(_) => {
            return Err(invalid("INVALID_PAYMENT_NOTE", "payment_note must be text"));
        }
    };
    Ok(PaymentFields {
        paid_on,
        method,
        note,
    })
}

fn method_list_error() -> AppError {
    let keys = PaymentMethod::ALL
        .into_iter()
        .filter(|m| *m != PaymentMethod::Stripe)
        .map(PaymentMethod::key)
        .collect::<Vec<_>>()
        .join(", ");
    invalid(
        "INVALID_PAYMENT_METHOD",
        format!("payment_method must be one of: {keys}"),
    )
}

/// Whether a body sent to PUT /api/invoices/:id for an invoice that is
/// already paid asks to change its payment, which that route doesn't do
/// (`409 ALREADY_PAID`): any `paid_on`, or a `payment_method` or
/// `payment_note` other than the stored `method` / `note`. The invoice as
/// fetched and sent back carries those two unchanged, and `paid_on` isn't
/// part of it.
pub fn asks_to_change(body: &JsonBody, method: Option<&str>, note: Option<&str>) -> bool {
    let paid_on = match body.get("paid_on") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(_) => true,
    };
    let method_changes = match body.get("payment_method") {
        None => false,
        Some(Value::Null) => method.is_some(),
        Some(Value::String(s)) => s.trim() != method.unwrap_or_default(),
        Some(_) => true,
    };
    let note_changes = match body.get("payment_note") {
        None => false,
        Some(Value::Null) => note.is_some(),
        Some(Value::String(s)) => {
            let line = one_line(s);
            (!line.is_empty()).then_some(line.as_str()) != note
        }
        Some(_) => true,
    };
    paid_on || method_changes || note_changes
}

/// `paid_on` against the account's `today` and the invoice's issue date:
/// not in the future, not before 2000, not more than a year before the issue
/// date (a deposit can come in before the invoice is written, but not years).
pub fn check_paid_on(
    paid_on: NaiveDate,
    today: NaiveDate,
    issue_date: Option<NaiveDate>,
) -> Result<(), AppError> {
    if paid_on > today {
        return Err(invalid(
            "INVALID_PAID_ON",
            "The paid date can't be in the future",
        ));
    }
    if paid_on.year() < 2000 {
        return Err(invalid(
            "INVALID_PAID_ON",
            "The paid date must be in 2000 or later",
        ));
    }
    if let Some(issued) = issue_date
        && paid_on < issued - Duration::days(366)
    {
        return Err(invalid(
            "INVALID_PAID_ON",
            "The paid date can't be more than a year before the invoice's issue date",
        ));
    }
    Ok(())
}

/// The `paid_at` to store for a payment on `paid_on` (checked): now when
/// it's the account's today (or not given), else noon of that day in the
/// account's time zone.
pub async fn paid_at_for(
    conn: &mut PgConnection,
    clock: &accounts::LocalClock,
    paid_on: Option<NaiveDate>,
) -> Result<DateTime<Utc>, sqlx::Error> {
    match paid_on {
        None => Ok(Utc::now()),
        Some(day) if day == clock.today => Ok(Utc::now()),
        Some(day) => {
            sqlx::query_scalar("SELECT ($1::date + time '12:00') AT TIME ZONE $2")
                .bind(day)
                .bind(&clock.tz)
                .fetch_one(conn)
                .await
        }
    }
}

/// What marking an invoice paid stores.
pub struct NewPayment {
    pub paid_at: DateTime<Utc>,
    pub method: Option<&'static str>,
    pub note: Option<String>,
}

/// The payment to store when an invoice becomes paid by hand, from the
/// body's payment fields (all optional).
pub async fn new_payment(
    conn: &mut PgConnection,
    account_id: i64,
    body: &JsonBody,
    issue_date: Option<NaiveDate>,
) -> Result<NewPayment, AppError> {
    let f = parse_fields(body)?;
    let clock = accounts::local_clock(&mut *conn, account_id).await?;
    if let Some(day) = f.paid_on {
        check_paid_on(day, clock.today, issue_date)?;
    }
    Ok(NewPayment {
        paid_at: paid_at_for(conn, &clock, f.paid_on).await?,
        method: f.method.flatten().map(PaymentMethod::key),
        note: f.note.flatten(),
    })
}

#[derive(FromRow)]
struct PaidInvoice {
    status: Option<String>,
    issue_date: Option<NaiveDate>,
    paid_day: Option<NaiveDate>,
    paid_online: bool,
    payment_method: Option<String>,
    /// A completed Stripe checkout was logged for it at any time.
    has_checkout: bool,
}

/// PUT /api/invoices/:id/payment: a paid invoice's paid date, method and
/// note. `409 NOT_PAID` for an invoice that isn't paid, `409 PAID_ONLINE`
/// for one the client paid online.
pub async fn update(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> BareResult<Json<InvoiceDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let clock = accounts::local_clock(&mut t.tx, t.account.id).await?;
    let inv: PaidInvoice = sqlx::query_as(&format!(
        "SELECT i.status, i.issue_date, (i.paid_at AT TIME ZONE $2)::date AS paid_day,
                {PAID_ONLINE_SQL} AS paid_online, i.payment_method,
                EXISTS (SELECT 1 FROM payment_events pe
                         WHERE pe.account_id = i.account_id AND pe.invoice_id = i.id
                           AND pe.event_type = 'checkout.session.completed') AS has_checkout
           FROM invoices i WHERE i.id = $1 AND i.account_id = $3 FOR UPDATE OF i"
    ))
    .bind(id)
    .bind(&clock.tz)
    .bind(t.account.id)
    .fetch_one(&mut *t.tx)
    .await?;
    if inv.status.as_deref() != Some("paid") {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "NOT_PAID",
            "Only a paid invoice has a payment to change",
        )
        .into());
    }
    if inv.paid_online {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "PAID_ONLINE",
            "This invoice was paid online, so its payment comes from Stripe and can't be changed here",
        )
        .into());
    }
    let f = parse_fields(&body)?;
    if f.is_empty() {
        return Err(AppError::validation("Send paid_on, payment_method or payment_note").into());
    }
    // A new day moves paid_at (or sets it, on an invoice marked paid before
    // dates were recorded); the same day keeps the time it has.
    let paid_at = match f.paid_on {
        Some(day) if Some(day) != inv.paid_day => {
            check_paid_on(day, clock.today, inv.issue_date)?;
            Some(paid_at_for(&mut t.tx, &clock, Some(day)).await?)
        }
        _ => None,
    };
    let method = match f.method {
        Some(m) => m,
        None => inv.payment_method.as_deref().and_then(PaymentMethod::parse),
    };
    // With no method, PAID_ONLINE_SQL looks for a checkout logged at or before
    // paid_at. This invoice wasn't paid online (checked above), so a checkout
    // logged for it didn't pay it (e.g. a duplicate that came after it was
    // marked paid): record "other" in place of none, so that moving the date
    // past that checkout, or adding a missing one, can't turn a hand-recorded
    // payment into an online one.
    let method = match method {
        None if inv.has_checkout => Some(PaymentMethod::Other),
        m => m,
    };
    sqlx::query(
        "UPDATE invoices SET
           paid_at = COALESCE($2, paid_at),
           payment_method = $3,
           payment_note = CASE WHEN $4 THEN $5 ELSE payment_note END,
           updated_at = now()
         WHERE id = $1 AND account_id = $6",
    )
    .bind(id)
    .bind(paid_at)
    .bind(method.map(PaymentMethod::key))
    .bind(f.note.is_some())
    .bind(f.note.flatten())
    .bind(t.account.id)
    .execute(&mut *t.tx)
    .await?;
    let inv = invoice_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(inv))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(v: Value) -> JsonBody {
        JsonBody(v.as_object().unwrap().clone())
    }

    fn date(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn keys_round_trip_and_match_the_check() {
        for m in PaymentMethod::ALL {
            assert_eq!(PaymentMethod::parse(m.key()), Some(m));
        }
        let sql = include_str!("../../migrations/0021_invoice_payment_record.sql");
        for m in PaymentMethod::ALL {
            assert!(sql.contains(&format!("'{}'", m.key())), "{}", m.key());
        }
        assert_eq!(PaymentMethod::parse("bitcoin"), None);
    }

    #[test]
    fn fields_are_optional_and_cleaned() {
        assert!(parse_fields(&body(json!({}))).unwrap().is_empty());
        let f = parse_fields(&body(json!({
            "paid_on": "2026-12-30",
            "payment_method": "check",
            "payment_note": "  Check\r\n#1042\t",
        })))
        .unwrap();
        assert_eq!(f.paid_on, Some(date("2026-12-30")));
        assert_eq!(f.method, Some(Some(PaymentMethod::Check)));
        assert_eq!(f.note, Some(Some("Check #1042".into())));
        let cleared = parse_fields(&body(json!({
            "paid_on": "", "payment_method": "", "payment_note": " \n ",
        })))
        .unwrap();
        assert_eq!(cleared.paid_on, None);
        assert_eq!(cleared.method, Some(None));
        assert_eq!(cleared.note, Some(None));
    }

    #[test]
    fn bad_fields_are_refused_with_their_code() {
        let code = |v: Value| parse_fields(&body(v)).unwrap_err().code;
        for bad in ["2026-13-01", "12/30/2026", "2026-12-30T10:00", "yesterday"] {
            assert_eq!(
                code(json!({ "paid_on": bad })),
                Some("INVALID_PAID_ON"),
                "{bad}"
            );
        }
        assert_eq!(
            code(json!({ "paid_on": 20261230 })),
            Some("INVALID_PAID_ON")
        );
        assert_eq!(
            code(json!({ "payment_method": "bitcoin" })),
            Some("INVALID_PAYMENT_METHOD")
        );
        // Only the webhook records an online payment.
        assert_eq!(
            code(json!({ "payment_method": "stripe" })),
            Some("INVALID_PAYMENT_METHOD")
        );
        assert_eq!(
            code(json!({ "payment_note": "x".repeat(201) })),
            Some("INVALID_PAYMENT_NOTE")
        );
        assert_eq!(
            code(json!({ "payment_note": 5 })),
            Some("INVALID_PAYMENT_NOTE")
        );
        assert!(parse_fields(&body(json!({ "payment_note": "x".repeat(200) }))).is_ok());
    }

    #[test]
    fn a_paid_invoice_sent_back_asks_no_change() {
        let asks = |v: Value| asks_to_change(&body(v), Some("check"), Some("#1042"));
        // Unchanged, as fetched (with stray spacing), or left out.
        assert!(!asks(json!({})));
        assert!(!asks(json!({ "internal_notes": "x", "paid_on": null })));
        assert!(!asks(
            json!({ "payment_method": "check", "payment_note": " #1042\n", "paid_on": "" })
        ));
        assert!(!asks_to_change(
            &body(json!({ "payment_method": null, "payment_note": "" })),
            None,
            None
        ));
        assert!(!asks_to_change(
            &body(json!({ "payment_method": "stripe" })),
            Some("stripe"),
            None
        ));
        // A new date, method or note.
        assert!(asks(json!({ "paid_on": "2026-12-30" })));
        assert!(asks(json!({ "payment_method": "cash" })));
        assert!(asks(json!({ "payment_method": null })));
        assert!(asks(json!({ "payment_note": "#1043" })));
        assert!(asks(json!({ "payment_note": null })));
        assert!(asks(json!({ "payment_method": 3 })));
    }

    #[test]
    fn paid_on_is_checked_against_today_and_the_issue_date() {
        let today = date("2027-01-02");
        assert!(check_paid_on(date("2027-01-02"), today, None).is_ok());
        assert!(check_paid_on(date("2026-12-30"), today, Some(date("2026-12-15"))).is_ok());
        assert!(check_paid_on(date("2027-01-03"), today, None).is_err());
        assert!(check_paid_on(date("1999-12-31"), today, None).is_err());
        // A deposit before the invoice is fine; years before it isn't.
        assert!(check_paid_on(date("2026-06-01"), today, Some(date("2026-12-15"))).is_ok());
        assert!(check_paid_on(date("2025-12-01"), today, Some(date("2026-12-15"))).is_err());
    }
}
