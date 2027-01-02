// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Recording a payment: when it came in (`paid_on`, on the account's clock)
//! and how (`payment_method`, `payment_note`), when an invoice is marked
//! paid and afterwards (PUT /api/invoices/:id/payment). Profit & Loss and the
//! accountant export count it on the day it came in. A Stripe payment keeps
//! Stripe's record. The field checks themselves are unit-tested in
//! `src/routes/invoice_payment.rs`; the cross-account check of the new route
//! is in `tenancy.rs`.

mod common;

use std::str::FromStr;

use axum::Router;
use axum::http::StatusCode;
use chef_server::config::{Config, PaymentsMode};
use chef_server::db::{MIGRATOR, begin_tenant};
use common::{Chef, JWT_SECRET, app, app_with};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, app: &Router, name: &str, tz: &str) -> Chef {
    let c = Chef::new(pool, app, name).await;
    let r = c.put("/api/settings", json!({ "timezone": tz })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    c
}

/// A sent invoice of $`amount` issued on `issue_date`. Returns its id.
async fn sent_invoice(c: &Chef, issue_date: &str, amount: i64) -> i64 {
    let r = c
        .post(
            "/api/invoices",
            json!({ "status": "sent", "issue_date": issue_date, "client_name": "Bo Chen",
                    "line_items": [{ "description": "Dinner", "quantity": 1, "unit_price": amount }] }),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    r.body["id"].as_i64().unwrap()
}

fn num(v: &Value) -> Decimal {
    Decimal::from_str(&v.as_f64().unwrap_or_else(|| panic!("{v}")).to_string()).unwrap()
}

/// The P&L revenue of `year`, and of its `month` (1-12).
async fn revenue(c: &Chef, year: i32, month: usize) -> (Decimal, Decimal) {
    let r = c.get(&format!("/api/costs/pnl?year={year}")).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    (
        num(&r.body["totals"]["revenue"]),
        num(&r.body["months"][month - 1]["revenue"]),
    )
}

/// The income export of `year` as rows of fields, header left out.
async fn income(c: &Chef, year: i32) -> Vec<Vec<String>> {
    let r = c
        .get(&format!("/api/costs/accountant/income?year={year}"))
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.text);
    let mut lines = r.text.split("\r\n").filter(|l| !l.is_empty());
    assert_eq!(
        lines.next().unwrap(),
        "Date Paid,Invoice Number,Client,Subtotal,Sales Tax,Total,Payment Method,Payment Note"
    );
    // The fields here have no commas or quotes inside.
    lines
        .map(|l| {
            l.split(',')
                .map(|f| f.trim_matches('"').to_string())
                .collect()
        })
        .collect()
}

async fn paid_at_utc(pool: &PgPool, id: i64) -> String {
    sqlx::query_scalar("SELECT to_char(paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') FROM invoices WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The account's today plus `days`, as YYYY-MM-DD.
async fn local_day(pool: &PgPool, tz: &str, days: i32) -> String {
    sqlx::query_scalar("SELECT to_char((now() AT TIME ZONE $1)::date + $2, 'YYYY-MM-DD')")
        .bind(tz)
        .bind(days)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A check that came in on Dec 31 (Los Angeles) but is marked later counts
/// in the year it came in, in Profit & Loss and the export, with its method
/// and note; so does one paid on Jan 1 in a UTC+14 zone, whose noon is still
/// Dec 31 in UTC.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_backdated_payment_counts_on_the_day_it_came_in(pool: PgPool) {
    let app = app(pool.clone());
    let la = chef(&pool, &app, "West Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&la, "2025-12-15", 300).await;
    let r = la
        .put(
            &format!("/api/invoices/{id}"),
            json!({ "status": "paid", "paid_on": "2025-12-31", "payment_method": "check",
                    "payment_note": "Check\n#1042" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["status"], "paid");
    assert_eq!(r.body["payment_method"], "check");
    assert_eq!(r.body["payment_note"], "Check #1042");
    assert_eq!(r.body["paid_online"], 0);
    // Noon in Los Angeles (PST, UTC-8).
    assert_eq!(r.body["paid_at"], "2025-12-31 20:00:00");
    assert_eq!(
        revenue(&la, 2025, 12).await,
        (Decimal::from(300), Decimal::from(300))
    );
    assert_eq!(revenue(&la, 2026, 1).await.0, Decimal::ZERO);
    let rows = income(&la, 2025).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0][0], "2025-12-31");
    assert_eq!(rows[0][6], "Check");
    assert_eq!(rows[0][7], "Check #1042");
    assert!(income(&la, 2026).await.is_empty());
    // The list shows the method beside the date.
    let list = la.get("/api/invoices").await.body;
    assert_eq!(list[0]["payment_method"], "check");
    assert_eq!(list[0]["paid_at"], "2025-12-31 20:00:00");

    let east = chef(&pool, &app, "East Kitchen", "Pacific/Kiritimati").await;
    let id = sent_invoice(&east, "2024-12-20", 120).await;
    let r = east
        .put(
            &format!("/api/invoices/{id}"),
            json!({ "status": "paid", "paid_on": "2025-01-01", "payment_method": "zelle" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    // Noon on Jan 1 at UTC+14 is 22:00 on Dec 31 in UTC...
    assert_eq!(paid_at_utc(&pool, id).await, "2024-12-31 22:00");
    // ...and the books, on the account's clock, say Jan 1.
    assert_eq!(
        revenue(&east, 2025, 1).await,
        (Decimal::from(120), Decimal::from(120))
    );
    assert_eq!(revenue(&east, 2024, 12).await.0, Decimal::ZERO);
    let rows = income(&east, 2025).await;
    assert_eq!(rows[0][0], "2025-01-01");
    assert_eq!(rows[0][6], "Zelle");
    assert_eq!(rows[0][7], "");
    assert!(income(&east, 2024).await.is_empty());
}

/// Without a date (or with today's) it's the moment it's marked, as before;
/// a future date, a bad method and a long note are refused and nothing is
/// saved; the database refuses an unknown method too.
#[sqlx::test(migrator = "MIGRATOR")]
async fn today_is_now_and_bad_payments_are_refused(pool: PgPool) {
    let app = app(pool.clone());
    let tz = "America/Los_Angeles";
    let c = chef(&pool, &app, "Plain Kitchen", tz).await;
    let today = local_day(&pool, tz, 0).await;
    let now_utc: String =
        sqlx::query_scalar("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24')")
            .fetch_one(&pool)
            .await
            .unwrap();

    let plain = sent_invoice(&c, &today, 50).await;
    let r = c
        .put(
            &format!("/api/invoices/{plain}"),
            json!({ "status": "paid" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(r.body["payment_method"].is_null());
    assert!(r.body["payment_note"].is_null());
    assert!(paid_at_utc(&pool, plain).await.starts_with(&now_utc));

    let on_today = sent_invoice(&c, &today, 50).await;
    let r = c
        .put(
            &format!("/api/invoices/{on_today}"),
            json!({ "status": "paid", "paid_on": today, "payment_method": "cash" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(paid_at_utc(&pool, on_today).await.starts_with(&now_utc));
    assert_eq!(r.body["payment_method"], "cash");

    let id = sent_invoice(&c, &today, 80).await;
    let path = format!("/api/invoices/{id}");
    let tomorrow = local_day(&pool, tz, 1).await;
    for (body, code) in [
        (json!({ "paid_on": tomorrow }), "INVALID_PAID_ON"),
        (json!({ "paid_on": "1999-12-31" }), "INVALID_PAID_ON"),
        (json!({ "paid_on": "12/30/2026" }), "INVALID_PAID_ON"),
        (
            json!({ "payment_method": "bitcoin" }),
            "INVALID_PAYMENT_METHOD",
        ),
        (
            json!({ "payment_method": "stripe" }),
            "INVALID_PAYMENT_METHOD",
        ),
        (
            json!({ "payment_note": "x".repeat(201) }),
            "INVALID_PAYMENT_NOTE",
        ),
    ] {
        let mut full = body.clone();
        full["status"] = json!("paid");
        let r = c.put(&path, full).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{body}: {}", r.body);
        assert_eq!(r.body["code"], code, "{body}");
        assert_eq!(c.get(&path).await.body["status"], "sent", "{body}");
    }
    // More than a year before the invoice's issue date.
    let issued = sent_invoice(&c, "2026-06-01", 10).await;
    let r = c
        .put(
            &format!("/api/invoices/{issued}"),
            json!({ "status": "paid", "paid_on": "2025-05-01" }),
        )
        .await;
    assert_eq!(r.body["code"], "INVALID_PAID_ON", "{}", r.body);

    let refused = sqlx::query("UPDATE invoices SET payment_method = 'bitcoin' WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await;
    assert!(
        refused.is_err_and(|e| e.to_string().contains("invoices_payment_method_check")),
        "the CHECK refuses an unknown method"
    );
    let long = sqlx::query("UPDATE invoices SET payment_note = repeat('x', 201) WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await;
    assert!(long.is_err(), "the CHECK refuses a long note");
}

/// The invoice builder sends the whole form; an invoice can also be created
/// as paid. Both take the payment fields.
#[sqlx::test(migrator = "MIGRATOR")]
async fn the_full_form_and_a_new_paid_invoice_take_the_payment(pool: PgPool) {
    let app = app(pool.clone());
    let c = chef(&pool, &app, "Form Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&c, "2025-11-20", 200).await;
    let mut form = c.get(&format!("/api/invoices/{id}")).await.body;
    form["status"] = json!("paid");
    form["paid_on"] = json!("2025-11-28");
    form["payment_method"] = json!("venmo");
    let r = c.put(&format!("/api/invoices/{id}"), form).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["paid_at"], "2025-11-28 20:00:00");
    assert_eq!(r.body["payment_method"], "venmo");
    assert_eq!(r.body["total"], 200.0);

    let r = c
        .post(
            "/api/invoices",
            json!({ "status": "paid", "issue_date": "2025-10-01", "paid_on": "2025-10-02",
                    "payment_method": "bank_transfer", "payment_note": "ACH",
                    "line_items": [{ "quantity": 1, "unit_price": 75 }] }),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    // PDT (UTC-7) in October.
    assert_eq!(r.body["paid_at"], "2025-10-02 19:00:00");
    assert_eq!(r.body["payment_method"], "bank_transfer");
    assert_eq!(r.body["payment_note"], "ACH");
    assert_eq!(revenue(&c, 2025, 10).await.1, Decimal::from(75));
    // Created paid with nothing else: paid now, so it counts this year.
    let r = c
        .post(
            "/api/invoices",
            json!({ "status": "paid", "line_items": [{ "quantity": 1, "unit_price": 5 }] }),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    assert!(r.body["paid_at"].is_string(), "{}", r.body);
    // A draft or sent invoice takes no payment fields.
    let r = c
        .post(
            "/api/invoices",
            json!({ "status": "sent", "paid_on": "2025-10-02", "payment_method": "cash" }),
        )
        .await;
    assert!(r.body["paid_at"].is_null());
    assert!(r.body["payment_method"].is_null());
}

/// PUT /api/invoices/:id/payment changes a paid invoice's date, method and
/// note, one field at a time; it refuses an invoice that isn't paid.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_paid_invoices_payment_can_be_corrected(pool: PgPool) {
    let app = app(pool.clone());
    let c = chef(&pool, &app, "Fix Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&c, "2025-12-01", 100).await;
    let pay = format!("/api/invoices/{id}/payment");

    let r = c.put(&pay, json!({ "paid_on": "2025-12-02" })).await;
    assert_eq!(r.status, StatusCode::CONFLICT, "{}", r.body);
    assert_eq!(r.body["code"], "NOT_PAID");

    c.put(
        &format!("/api/invoices/{id}"),
        json!({ "status": "paid", "paid_on": "2025-12-31", "payment_method": "cash" }),
    )
    .await;
    // Marked in the wrong year: moved back a day, the method fixed.
    let r = c
        .put(
            &pay,
            json!({ "paid_on": "2025-12-30", "payment_method": "check", "payment_note": "#77" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["paid_at"], "2025-12-30 20:00:00");
    assert_eq!(r.body["payment_method"], "check");
    assert_eq!(r.body["payment_note"], "#77");
    assert_eq!(r.body["status"], "paid");
    // Only the note: the rest stays.
    let r = c.put(&pay, json!({ "payment_note": "" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(r.body["payment_note"].is_null());
    assert_eq!(r.body["payment_method"], "check");
    assert_eq!(r.body["paid_at"], "2025-12-30 20:00:00");
    // The same day keeps the time it has (here: a payment marked now).
    let today = local_day(&pool, "America/Los_Angeles", 0).await;
    let now = sent_invoice(&c, &today, 10).await;
    c.put(&format!("/api/invoices/{now}"), json!({ "status": "paid" }))
        .await;
    let before = paid_at_utc(&pool, now).await;
    let r = c
        .put(
            &format!("/api/invoices/{now}/payment"),
            json!({ "paid_on": today, "payment_method": "other" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(paid_at_utc(&pool, now).await, before);
    // Cleared method; refused fields and empty bodies change nothing.
    let r = c.put(&pay, json!({ "payment_method": null })).await;
    assert!(r.body["payment_method"].is_null(), "{}", r.body);
    let tomorrow = local_day(&pool, "America/Los_Angeles", 1).await;
    for (body, status) in [
        (json!({ "paid_on": tomorrow }), StatusCode::BAD_REQUEST),
        (
            json!({ "payment_method": "stripe" }),
            StatusCode::BAD_REQUEST,
        ),
        (json!({}), StatusCode::BAD_REQUEST),
    ] {
        let r = c.put(&pay, body.clone()).await;
        assert_eq!(r.status, status, "{body}: {}", r.body);
    }
    let kept = c.get(&format!("/api/invoices/{id}")).await.body;
    assert_eq!(kept["paid_at"], "2025-12-30 20:00:00");
    assert_eq!(revenue(&c, 2025, 12).await.1, Decimal::from(100));
    // The account's data export carries the fields.
    let export = c.get("/api/settings/export").await;
    assert_eq!(export.status, StatusCode::OK);
    let text = export.text;
    assert!(text.contains("\"payment_method\":\"other\""), "{text}");
    assert!(text.contains("\"payment_note\":null"));
}

const WHSEC: &str = "whsec_test";

fn stripe_config() -> Config {
    Config {
        payments_mode: PaymentsMode::Stripe,
        stripe_secret_key: Some("sk_test_123".into()),
        stripe_webhook_secret: Some(WHSEC.into()),
        // Never called: these tests only send webhooks.
        stripe_api_base: "http://127.0.0.1:9".into(),
        ..Config::for_tests(JWT_SECRET)
    }
}

async fn send_webhook(app: &Router, body: &Value) -> StatusCode {
    use axum::body::Body;
    use tower::ServiceExt;
    let raw = serde_json::to_vec(body).unwrap();
    let t = chrono::Utc::now().timestamp();
    let sig = chef_server::stripe::sign(WHSEC, t, &raw);
    app.clone()
        .oneshot(
            axum::http::Request::post("/api/payments/webhook")
                .header("content-type", "application/json")
                .header("stripe-signature", format!("t={t},v1={sig}"))
                .body(Body::from(raw))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

/// A client's online payment is marked paid by the webhook as before (now,
/// recorded as Stripe); its payment can't be changed by hand, nor can an
/// older one found through its logged checkout.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_stripe_payment_keeps_stripes_record(pool: PgPool) {
    let (app, _) = app_with(pool.clone(), stripe_config());
    let c = chef(&pool, &app, "Online Kitchen", "America/Los_Angeles").await;
    let today = local_day(&pool, "America/Los_Angeles", 0).await;
    let id = sent_invoice(&c, &today, 90).await;
    let event = json!({
        "id": "evt_pay_1", "type": "checkout.session.completed",
        "data": { "object": { "payment_intent": "pi_1", "amount_total": 9000,
                              "metadata": { "invoice_id": id.to_string() } } }
    });
    assert_eq!(send_webhook(&app, &event).await, StatusCode::OK);
    let inv = c.get(&format!("/api/invoices/{id}")).await.body;
    assert_eq!(inv["status"], "paid");
    assert_eq!(inv["payment_method"], "stripe");
    assert_eq!(inv["paid_online"], 1);
    let year: i32 = today[..4].parse().unwrap();
    let rows = income(&c, year).await;
    assert_eq!(rows[0][6], "Online (Stripe)");
    let r = c
        .put(
            &format!("/api/invoices/{id}/payment"),
            json!({ "paid_on": today, "payment_method": "cash" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::CONFLICT, "{}", r.body);
    assert_eq!(r.body["code"], "PAID_ONLINE");

    // Paid online before methods were recorded: found by its checkout.
    let old = sent_invoice(&c, "2025-03-01", 40).await;
    sqlx::query(
        "UPDATE invoices SET status = 'paid', paid_at = '2025-03-02 18:00:00+00' WHERE id = $1",
    )
    .bind(old)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO payment_events
           (account_id, invoice_id, event_type, stripe_event_id, amount, status, created_at)
         SELECT account_id, id, 'checkout.session.completed', 'evt_old', total, 'paid', paid_at
           FROM invoices WHERE id = $1",
    )
    .bind(old)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        c.get(&format!("/api/invoices/{old}")).await.body["paid_online"],
        1
    );
    let r = c
        .put(
            &format!("/api/invoices/{old}/payment"),
            json!({ "payment_method": "cash" }),
        )
        .await;
    assert_eq!(r.body["code"], "PAID_ONLINE", "{}", r.body);
    assert_eq!(income(&c, 2025).await[0][6], "Online (Stripe)");
}

/// Row-level security covers the new columns: another account's tenant
/// transaction can neither see nor change them.
#[sqlx::test(migrator = "MIGRATOR")]
async fn another_account_cannot_touch_the_payment(pool: PgPool) {
    let app = app(pool.clone());
    let a = chef(&pool, &app, "Alpha Kitchen", "UTC").await;
    let b = chef(&pool, &app, "Beta Kitchen", "UTC").await;
    let id = sent_invoice(&a, "2025-05-01", 30).await;
    a.put(
        &format!("/api/invoices/{id}"),
        json!({ "status": "paid", "paid_on": "2025-05-02", "payment_method": "cash" }),
    )
    .await;
    let r = b
        .put(
            &format!("/api/invoices/{id}/payment"),
            json!({ "payment_method": "check" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND, "{}", r.body);

    let mut tx = begin_tenant(&pool, b.id).await.unwrap();
    let seen: Option<String> =
        sqlx::query_scalar("SELECT payment_method FROM invoices WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .unwrap();
    assert_eq!(seen, None);
    let changed = sqlx::query("UPDATE invoices SET payment_method = 'check' WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 0);
    tx.commit().await.unwrap();
    let kept = a.get(&format!("/api/invoices/{id}")).await.body;
    assert_eq!(kept["payment_method"], "cash");
}

/// An invoice marked paid before dates were recorded on every path (one
/// created as paid got no `paid_at`) is left out of Profit & Loss and the
/// export until the chef adds the day it came in with
/// PUT /api/invoices/:id/payment; then it counts on that day.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_paid_invoice_without_a_date_gets_one(pool: PgPool) {
    let app = app(pool.clone());
    let c = chef(&pool, &app, "Old Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&c, "2025-06-01", 140).await;
    sqlx::query("UPDATE invoices SET status = 'paid', paid_at = NULL WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    let inv = c.get(&format!("/api/invoices/{id}")).await.body;
    assert!(inv["paid_at"].is_null(), "{inv}");
    assert_eq!(inv["paid_online"], 0);
    assert_eq!(revenue(&c, 2025, 6).await.0, Decimal::ZERO);
    assert!(income(&c, 2025).await.is_empty());

    // A method alone keeps it undated.
    let pay = format!("/api/invoices/{id}/payment");
    let r = c.put(&pay, json!({ "payment_method": "zelle" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(r.body["paid_at"].is_null(), "{}", r.body);

    let r = c
        .put(
            &pay,
            json!({ "paid_on": "2025-06-10", "payment_method": "zelle" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    // Noon in Los Angeles (PDT, UTC-7).
    assert_eq!(r.body["paid_at"], "2025-06-10 19:00:00");
    assert_eq!(r.body["status"], "paid");
    assert_eq!(
        revenue(&c, 2025, 6).await,
        (Decimal::from(140), Decimal::from(140))
    );
    let rows = income(&c, 2025).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0][0], "2025-06-10");
    assert_eq!(rows[0][6], "Zelle");
    let list = c.get("/api/invoices").await.body;
    assert_eq!(list[0]["paid_at"], "2025-06-10 19:00:00");
}

/// A completed checkout logged for an invoice after it was marked paid by
/// hand (a duplicate) never makes it an online payment: moving its date past
/// that checkout records "other" when no method was picked, so the lookup
/// for invoices paid before methods were recorded doesn't find it.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_later_checkout_doesnt_make_a_hand_payment_online(pool: PgPool) {
    let app = app(pool.clone());
    let c = chef(&pool, &app, "Twice Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&c, "2025-03-01", 60).await;
    let r = c
        .put(
            &format!("/api/invoices/{id}"),
            json!({ "status": "paid", "paid_on": "2025-03-02" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(r.body["payment_method"].is_null());
    sqlx::query(
        "INSERT INTO payment_events
           (account_id, invoice_id, event_type, stripe_event_id, amount, status, created_at)
         SELECT account_id, id, 'checkout.session.completed', 'evt_dup', total, 'paid',
                '2025-03-05 18:00:00+00'
           FROM invoices WHERE id = $1",
    )
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    let pay = format!("/api/invoices/{id}/payment");
    assert_eq!(
        c.get(&format!("/api/invoices/{id}")).await.body["paid_online"],
        0
    );

    let r = c
        .put(
            &pay,
            json!({ "paid_on": "2025-03-10", "payment_method": null }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["paid_at"], "2025-03-10 19:00:00");
    assert_eq!(r.body["payment_method"], "other");
    assert_eq!(r.body["paid_online"], 0);
    assert_eq!(income(&c, 2025).await[0][6], "Other");
    // Still the chef's to change.
    let r = c.put(&pay, json!({ "payment_method": "cash" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["payment_method"], "cash");

    // Without a logged checkout, "not recorded" stays not recorded.
    let plain = sent_invoice(&c, "2025-03-01", 20).await;
    c.put(
        &format!("/api/invoices/{plain}"),
        json!({ "status": "paid", "paid_on": "2025-03-02" }),
    )
    .await;
    let r = c
        .put(
            &format!("/api/invoices/{plain}/payment"),
            json!({ "paid_on": "2025-03-10", "payment_method": null }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert!(r.body["payment_method"].is_null(), "{}", r.body);
}

/// PUT /api/invoices/:id doesn't change a paid invoice's payment, so it
/// refuses a body that asks to (409 ALREADY_PAID, pointing to the payment
/// route) rather than ignore it; the invoice as fetched and sent back, or a
/// notes change, still goes through.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_paid_invoices_payment_isnt_changed_through_the_invoice(pool: PgPool) {
    let app = app(pool.clone());
    let c = chef(&pool, &app, "Record Kitchen", "America/Los_Angeles").await;
    let id = sent_invoice(&c, "2025-09-01", 90).await;
    let path = format!("/api/invoices/{id}");
    c.put(
        &path,
        json!({ "status": "paid", "paid_on": "2025-09-03", "payment_method": "check",
                "payment_note": "#5" }),
    )
    .await;
    for body in [
        json!({ "status": "paid", "paid_on": "2025-09-04" }),
        json!({ "paid_on": "2025-09-04" }),
        json!({ "status": "paid", "payment_method": "cash" }),
        json!({ "payment_note": "#6" }),
    ] {
        let r = c.put(&path, body.clone()).await;
        assert_eq!(r.status, StatusCode::CONFLICT, "{body}: {}", r.body);
        assert_eq!(r.body["code"], "ALREADY_PAID", "{body}");
        assert!(
            r.body["error"]
                .as_str()
                .unwrap()
                .contains("/api/invoices/:id/payment")
        );
    }
    let mut fetched = c.get(&path).await.body;
    fetched["internal_notes"] = json!("Paid at the door");
    let r = c.put(&path, fetched).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["internal_notes"], "Paid at the door");
    let r = c.put(&path, json!({ "status": "paid" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    let kept = c.get(&path).await.body;
    assert_eq!(kept["paid_at"], "2025-09-03 19:00:00");
    assert_eq!(kept["payment_method"], "check");
    assert_eq!(kept["payment_note"], "#5");
}
