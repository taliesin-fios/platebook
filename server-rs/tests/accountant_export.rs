// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! The accountant export (GET /api/costs/accountant/{file}): income,
//! expenses, mileage log and QuickBooks bank-upload CSVs whose totals match
//! Profit & Loss for the same period. Cross-account checks are in
//! `tenancy.rs`; the CSV formatting itself is unit-tested in
//! `src/routes/accountant.rs`.

mod common;

use std::str::FromStr;

use axum::http::StatusCode;
use chef_server::db::MIGRATOR;
use common::{Chef, TestResponse, app};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, name: &str) -> Chef {
    Chef::new(pool, &app(pool.clone()), name).await
}

async fn client(c: &Chef, name: &str) -> i64 {
    let r = c.post("/api/clients", json!({ "name": name })).await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    r.body["id"].as_i64().unwrap()
}

/// A session on `date` with `fields`; then its status is set directly.
async fn session(
    pool: &PgPool,
    c: &Chef,
    client: i64,
    date: &str,
    status: &str,
    fields: Value,
) -> i64 {
    let mut body = json!({ "client_id": client, "session_date": date });
    for (k, v) in fields.as_object().unwrap() {
        body[k] = v.clone();
    }
    let r = c.post("/api/sessions", body).await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    let id = r.body["id"].as_i64().unwrap();
    sqlx::query("UPDATE sessions SET status = $2 WHERE id = $1")
        .bind(id)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// An invoice for `client` (and `session`), then given its status, payment
/// time, amounts, materials cost and deletion directly. Returns its number.
#[allow(clippy::too_many_arguments)]
async fn invoice(
    pool: &PgPool,
    c: &Chef,
    client: Option<i64>,
    session: Option<i64>,
    status: &str,
    paid_at: &str,
    subtotal: i64,
    tax: i64,
    materials: Option<&str>,
    deleted: bool,
) -> String {
    let r = c
        .post(
            "/api/invoices",
            json!({ "client_id": client, "session_id": session, "status": "sent",
                    "line_items": [{ "quantity": 1, "unit_price": subtotal }] }),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    let id = r.body["id"].as_i64().unwrap();
    sqlx::query(
        "UPDATE invoices SET status = $2, paid_at = $3::timestamptz, subtotal = $4,
                tax_amount = $5, total = $4 + $5, materials_cost = $6::numeric,
                deleted_at = CASE WHEN $7 THEN now() END
          WHERE id = $1",
    )
    .bind(id)
    .bind(status)
    .bind(paid_at)
    .bind(Decimal::from(subtotal))
    .bind(Decimal::from(tax))
    .bind(materials)
    .bind(deleted)
    .execute(pool)
    .await
    .unwrap();
    r.body["invoice_number"].as_str().unwrap().to_string()
}

/// Parses an RFC 4180 CSV (quoted fields, CRLF line ends) into rows of fields.
fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut rows = vec![];
    let mut row = vec![];
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if quoted {
            match ch {
                '"' if chars.peek() == Some(&'"') => {
                    field.push('"');
                    chars.next();
                }
                '"' => quoted = false,
                _ => field.push(ch),
            }
        } else {
            match ch {
                '"' => quoted = true,
                ',' => row.push(std::mem::take(&mut field)),
                '\r' => {
                    assert_eq!(chars.next(), Some('\n'), "CR without LF");
                    row.push(std::mem::take(&mut field));
                    rows.push(std::mem::take(&mut row));
                }
                '\n' => panic!("bare LF line end in {text:?}"),
                _ => field.push(ch),
            }
        }
    }
    assert!(
        field.is_empty() && row.is_empty(),
        "no CRLF after the last row"
    );
    rows
}

/// The CSV's rows after the header, checking the header is `header`.
fn rows_of(r: &TestResponse, header: &str) -> Vec<Vec<String>> {
    assert_eq!(r.status, StatusCode::OK, "{}", r.text);
    assert_eq!(r.headers["content-type"], "text/csv; charset=utf-8");
    assert!(!r.text.starts_with('\u{feff}'), "no byte order mark");
    let mut rows = parse_csv(&r.text);
    assert_eq!(rows.remove(0).join(","), header);
    rows
}

const INCOME: &str =
    "Date Paid,Invoice Number,Client,Subtotal,Sales Tax,Total,Payment Method,Payment Note";
const EXPENSES: &str = "Date,Category,Description,Client,Invoice Number,Amount";
const MILEAGE: &str = "Date,Client,Miles,Rate Per Mile,Mileage Deduction";
const QUICKBOOKS: &str = "Date,Description,Amount";

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or_else(|_| panic!("not a number: {s:?}"))
}

fn sum(rows: &[Vec<String>], col: usize) -> Decimal {
    rows.iter().map(|r| dec(&r[col])).sum()
}

/// A JSON number from the P&L as a Decimal.
fn num(v: &Value) -> Decimal {
    dec(&v.as_f64().unwrap_or_else(|| panic!("{v}")).to_string())
}

/// The P&L of `year` summed over months `from..=to`: revenue, sales tax,
/// ingredient costs, mileage.
async fn pnl_months(c: &Chef, year: i32, from: usize, to: usize) -> [Decimal; 4] {
    let r = c.get(&format!("/api/costs/pnl?year={year}")).await.body;
    let months = &r["months"].as_array().unwrap()[from - 1..to];
    let col = |k: &str| months.iter().map(|m| num(&m[k])).sum::<Decimal>();
    [
        col("revenue"),
        col("sales_tax"),
        col("ingredient_costs"),
        col("mileage"),
    ]
}

/// One account's 2024 books with everything Profit & Loss leaves out.
async fn books(pool: &PgPool, c: &Chef) -> (String, String) {
    let bo = client(c, "Bo Chen").await;
    let held = session(
        pool,
        c,
        bo,
        "2024-03-10",
        "Completed",
        json!({ "ingredient_cost": 40, "miles_driven": 12.5 }),
    )
    .await;
    session(
        pool,
        c,
        bo,
        "2024-04-01",
        "Completed",
        json!({ "ingredient_cost": 10.5 }),
    )
    .await;
    session(
        pool,
        c,
        bo,
        "2024-05-01",
        "Confirmed",
        json!({ "ingredient_cost": 0, "miles_driven": 30 }),
    )
    .await;
    // Not counted: cancelled, another year.
    session(
        pool,
        c,
        bo,
        "2024-03-20",
        "Cancelled",
        json!({ "ingredient_cost": 99, "miles_driven": 99 }),
    )
    .await;
    session(
        pool,
        c,
        bo,
        "2023-03-10",
        "Completed",
        json!({ "ingredient_cost": 500, "miles_driven": 500 }),
    )
    .await;

    let paid = invoice(
        pool,
        c,
        Some(bo),
        Some(held),
        "paid",
        "2024-03-15 12:00:00+00",
        300,
        30,
        Some("999"),
        false,
    )
    .await;
    // A cake order: no session, its materials count in the month paid.
    let cake = invoice(
        pool,
        c,
        Some(bo),
        None,
        "paid",
        "2024-04-02 12:00:00+00",
        120,
        0,
        Some("35.25"),
        false,
    )
    .await;
    // Not counted: deleted, void, unpaid, another year.
    invoice(
        pool,
        c,
        Some(bo),
        None,
        "paid",
        "2024-03-16 12:00:00+00",
        1000,
        0,
        Some("1000"),
        true,
    )
    .await;
    invoice(
        pool,
        c,
        Some(bo),
        None,
        "void",
        "2024-03-17 12:00:00+00",
        1000,
        0,
        Some("1000"),
        false,
    )
    .await;
    invoice(
        pool,
        c,
        Some(bo),
        None,
        "sent",
        "2024-03-18 12:00:00+00",
        1000,
        0,
        Some("1000"),
        false,
    )
    .await;
    invoice(
        pool,
        c,
        Some(bo),
        None,
        "paid",
        "2023-03-15 12:00:00+00",
        1000,
        0,
        Some("1000"),
        false,
    )
    .await;
    (paid, cake)
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn the_years_files_match_profit_and_loss(pool: PgPool) {
    let c = chef(&pool, "Books Kitchen").await;
    let set = c
        .put(
            "/api/settings",
            json!({ "mileage_rates": { "2024": 0.67 } }),
        )
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    let (paid, cake) = books(&pool, &c).await;
    let [revenue, tax, costs, mileage] = pnl_months(&c, 2024, 1, 12).await;
    assert_eq!((revenue, tax, costs), (dec("420"), dec("30"), dec("85.75")));
    assert_eq!(mileage, dec("28.48"), "12.5 mi = $8.38, 30 mi = $20.10");

    let r = c.get("/api/costs/accountant/income?year=2024").await;
    assert!(
        r.headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("filename=\"income-2024.csv\"")
    );
    let income = rows_of(&r, INCOME);
    assert_eq!(
        income,
        vec![
            vec![
                "2024-03-15",
                &paid,
                "Bo Chen",
                "300.00",
                "30.00",
                "330.00",
                "Not recorded",
                ""
            ],
            vec![
                "2024-04-02",
                &cake,
                "Bo Chen",
                "120.00",
                "0.00",
                "120.00",
                "Not recorded",
                ""
            ],
        ]
    );
    assert_eq!(sum(&income, 3), revenue, "income = P&L revenue");
    assert_eq!(sum(&income, 4), tax, "sales tax = P&L sales tax");

    let expenses = rows_of(
        &c.get("/api/costs/accountant/expenses?year=2024").await,
        EXPENSES,
    );
    assert_eq!(
        expenses,
        vec![
            vec![
                "2024-03-10",
                "Ingredients",
                "Ingredients for a session",
                "Bo Chen",
                "",
                "40.00"
            ],
            vec![
                "2024-04-01",
                "Ingredients",
                "Ingredients for a session",
                "Bo Chen",
                "",
                "10.50"
            ],
            vec![
                "2024-04-02",
                "Materials",
                &format!("Materials for invoice {cake}"),
                "Bo Chen",
                &cake,
                "35.25"
            ],
        ]
    );
    assert_eq!(sum(&expenses, 5), costs, "expenses = P&L ingredient costs");

    let miles = rows_of(
        &c.get("/api/costs/accountant/mileage?year=2024").await,
        MILEAGE,
    );
    assert_eq!(
        miles,
        vec![
            vec!["2024-03-10", "Bo Chen", "12.5", "0.67", "8.38"],
            vec!["2024-05-01", "Bo Chen", "30", "0.67", "20.10"],
        ]
    );
    assert_eq!(sum(&miles, 4), mileage, "mileage = P&L mileage");

    let qb = rows_of(
        &c.get("/api/costs/accountant/quickbooks?year=2024").await,
        QUICKBOOKS,
    );
    assert_eq!(
        qb,
        vec![
            vec!["10/03/2024", "Ingredients for a session, Bo Chen", "-40.00"],
            vec![
                "15/03/2024",
                &format!("Payment for invoice {paid}, Bo Chen"),
                "330.00"
            ],
            vec!["01/04/2024", "Ingredients for a session, Bo Chen", "-10.50"],
            vec![
                "02/04/2024",
                &format!("Payment for invoice {cake}, Bo Chen"),
                "120.00"
            ],
            vec![
                "02/04/2024",
                &format!("Materials for invoice {cake}, Bo Chen"),
                "-35.25"
            ],
        ]
    );
    assert_eq!(
        sum(&qb, 2),
        revenue + tax - costs,
        "money in less money out"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_month_range_matches_those_months_of_profit_and_loss(pool: PgPool) {
    let c = chef(&pool, "Books Kitchen").await;
    let (paid, _) = books(&pool, &c).await;
    // March only.
    let [revenue, tax, costs, mileage] = pnl_months(&c, 2024, 3, 3).await;
    let r = c
        .get("/api/costs/accountant/income?year=2024&from_month=3&to_month=3")
        .await;
    assert!(
        r.headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("income-2024-03.csv")
    );
    let income = rows_of(&r, INCOME);
    assert_eq!(income.len(), 1);
    assert_eq!(income[0][1], paid);
    assert_eq!((sum(&income, 3), sum(&income, 4)), (revenue, tax));
    let expenses = rows_of(
        &c.get("/api/costs/accountant/expenses?year=2024&from_month=3&to_month=3")
            .await,
        EXPENSES,
    );
    assert_eq!(sum(&expenses, 5), costs);
    assert_eq!(costs, dec("40"));

    // April to December; no mileage rate for 2024, so miles count at $0.
    let [revenue, _, costs, mileage_rest] = pnl_months(&c, 2024, 4, 12).await;
    let q = "year=2024&from_month=4&to_month=12";
    let r = c.get(&format!("/api/costs/accountant/expenses?{q}")).await;
    assert!(
        r.headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("expenses-2024-04-to-12.csv")
    );
    assert_eq!(sum(&rows_of(&r, EXPENSES), 5), costs);
    let income = rows_of(
        &c.get(&format!("/api/costs/accountant/income?{q}")).await,
        INCOME,
    );
    assert_eq!(sum(&income, 3), revenue);
    let miles = rows_of(
        &c.get(&format!("/api/costs/accountant/mileage?{q}")).await,
        MILEAGE,
    );
    assert_eq!(miles, vec![vec!["2024-05-01", "Bo Chen", "30", "", "0.00"]]);
    assert_eq!(sum(&miles, 4), mileage_rest);
    assert_eq!(mileage + mileage_rest, Decimal::ZERO);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn payments_and_sessions_fall_in_the_account_time_zones_year(pool: PgPool) {
    // UTC-8 in winter.
    let c = chef(&pool, "Coast Kitchen").await;
    let set = c
        .put(
            "/api/settings",
            json!({ "timezone": "America/Los_Angeles" }),
        )
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    let lu = client(&c, "Lu").await;
    let dec31 = invoice(
        &pool,
        &c,
        Some(lu),
        None,
        "paid",
        "2025-01-01 05:00:00+00",
        100,
        0,
        Some("5"),
        false,
    )
    .await;
    let new_year = invoice(
        &pool,
        &c,
        Some(lu),
        None,
        "paid",
        "2024-01-01 07:00:00+00",
        100,
        0,
        None,
        false,
    )
    .await;
    let jan1 = invoice(
        &pool,
        &c,
        Some(lu),
        None,
        "paid",
        "2024-01-01 09:00:00+00",
        50,
        0,
        None,
        false,
    )
    .await;

    let income = rows_of(
        &c.get("/api/costs/accountant/income?year=2024").await,
        INCOME,
    );
    let dates: Vec<(&str, &str)> = income
        .iter()
        .map(|r| (r[0].as_str(), r[1].as_str()))
        .collect();
    assert_eq!(
        dates,
        vec![
            ("2024-01-01", jan1.as_str()),
            ("2024-12-31", dec31.as_str())
        ],
        "local dates; 2023-12-31 23:00 local is last year"
    );
    let [revenue, ..] = pnl_months(&c, 2024, 1, 12).await;
    assert_eq!(sum(&income, 3), revenue);
    let expenses = rows_of(
        &c.get("/api/costs/accountant/expenses?year=2024").await,
        EXPENSES,
    );
    assert_eq!(expenses.len(), 1);
    assert_eq!(expenses[0][0], "2024-12-31");
    let last_year = rows_of(
        &c.get("/api/costs/accountant/income?year=2023").await,
        INCOME,
    );
    assert_eq!(last_year.len(), 1);
    assert_eq!(last_year[0][..2], ["2023-12-31".to_string(), new_year]);
    let qb = rows_of(
        &c.get("/api/costs/accountant/quickbooks?year=2024&from_month=12")
            .await,
        QUICKBOOKS,
    );
    assert_eq!(qb.len(), 2);
    assert!(qb.iter().all(|r| r[0] == "31/12/2024"), "{qb:?}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn sessions_after_today_and_zero_amounts_are_left_out(pool: PgPool) {
    let c = chef(&pool, "Future Kitchen").await;
    c.put("/api/settings", json!({ "mileage_rates": { "2099": 1 } }))
        .await;
    let bo = client(&c, "Bo").await;
    session(
        &pool,
        &c,
        bo,
        "2099-06-01",
        "Confirmed",
        json!({ "ingredient_cost": 40, "miles_driven": 10 }),
    )
    .await;
    // A paid invoice with nothing to pay isn't a QuickBooks transaction.
    invoice(
        &pool,
        &c,
        Some(bo),
        None,
        "paid",
        "2024-06-01 12:00:00+00",
        0,
        0,
        Some("0"),
        false,
    )
    .await;
    assert_eq!(
        rows_of(
            &c.get("/api/costs/accountant/expenses?year=2099").await,
            EXPENSES
        )
        .len(),
        0
    );
    assert_eq!(
        rows_of(
            &c.get("/api/costs/accountant/mileage?year=2099").await,
            MILEAGE
        )
        .len(),
        0
    );
    assert_eq!(pnl_months(&c, 2099, 1, 12).await, [Decimal::ZERO; 4]);
    assert_eq!(
        rows_of(
            &c.get("/api/costs/accountant/income?year=2024").await,
            INCOME
        )
        .len(),
        1
    );
    assert_eq!(
        rows_of(
            &c.get("/api/costs/accountant/expenses?year=2024").await,
            EXPENSES
        )
        .len(),
        0
    );
    assert_eq!(
        rows_of(
            &c.get("/api/costs/accountant/quickbooks?year=2024").await,
            QUICKBOOKS
        )
        .len(),
        0
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn names_are_defused_and_online_payments_say_so(pool: PgPool) {
    let c = chef(&pool, "Safe Kitchen").await;
    let evil = client(&c, "=HYPERLINK(\"http://example.test\",\"x\")").await;
    let s = session(
        &pool,
        &c,
        evil,
        "2024-03-10",
        "Completed",
        json!({ "ingredient_cost": 40, "miles_driven": 5 }),
    )
    .await;
    let number = invoice(
        &pool,
        &c,
        Some(evil),
        Some(s),
        "paid",
        "2024-03-15 12:00:00+00",
        300,
        0,
        None,
        false,
    )
    .await;
    // The webhook marks the invoice paid and logs the checkout in one
    // transaction, so both carry the same time.
    sqlx::query(
        "INSERT INTO payment_events
           (account_id, invoice_id, event_type, stripe_event_id, amount, status, created_at)
         SELECT account_id, id, 'checkout.session.completed', 'evt_test_1', total, 'paid', paid_at
           FROM invoices WHERE invoice_number = $1 AND account_id = $2",
    )
    .bind(&number)
    .bind(c.id)
    .execute(&pool)
    .await
    .unwrap();
    // Marked paid by hand, then a checkout that completed afterwards (the
    // webhook leaves a paid invoice as it is): not an online payment.
    let by_hand = invoice(
        &pool,
        &c,
        Some(evil),
        None,
        "paid",
        "2024-03-20 12:00:00+00",
        50,
        0,
        None,
        false,
    )
    .await;
    sqlx::query(
        "INSERT INTO payment_events
           (account_id, invoice_id, event_type, stripe_event_id, amount, status, created_at)
         SELECT account_id, id, 'checkout.session.completed', 'evt_test_2', total, 'paid',
                paid_at + interval '1 day'
           FROM invoices WHERE invoice_number = $1 AND account_id = $2",
    )
    .bind(&by_hand)
    .bind(c.id)
    .execute(&pool)
    .await
    .unwrap();
    let name = "'=HYPERLINK(\"http://example.test\",\"x\")";
    let income = rows_of(
        &c.get("/api/costs/accountant/income?year=2024").await,
        INCOME,
    );
    assert_eq!(income.len(), 2, "{income:?}");
    assert_eq!(income[0][2], name);
    assert_eq!(income[0][6], "Online (Stripe)");
    assert_eq!(income[1][1], by_hand);
    assert_eq!(income[1][6], "Not recorded");
    let expenses = rows_of(
        &c.get("/api/costs/accountant/expenses?year=2024").await,
        EXPENSES,
    );
    assert_eq!(expenses[0][3], name);
    let miles = rows_of(
        &c.get("/api/costs/accountant/mileage?year=2024").await,
        MILEAGE,
    );
    assert_eq!(miles[0][1], name);
    let qb = rows_of(
        &c.get("/api/costs/accountant/quickbooks?year=2024").await,
        QUICKBOOKS,
    );
    assert!(
        qb.iter().all(|r| !r[1].starts_with(['=', '+', '-', '@'])),
        "{qb:?}"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn bad_requests_are_refused_before_the_shared_export_limit(pool: PgPool) {
    let c = chef(&pool, "Busy Kitchen").await;
    for url in [
        "/api/costs/accountant/payroll?year=2024",
        "/api/costs/accountant/income?year=1999",
        "/api/costs/accountant/income?year=2024&from_month=13",
        "/api/costs/accountant/income?year=2024&from_month=6&to_month=5",
    ] {
        for _ in 0..6 {
            let r = c.get(url).await;
            assert!(
                r.status == StatusCode::NOT_FOUND || r.status == StatusCode::BAD_REQUEST,
                "{url}: {} {}",
                r.status,
                r.text
            );
        }
    }
    // The limit is the CSV export limit, shared with Profit & Loss's CSV.
    for _ in 0..5 {
        assert_eq!(
            c.get("/api/costs/pnl/export-csv?year=2024").await.status,
            StatusCode::OK
        );
    }
    for file in ["income", "expenses", "mileage", "quickbooks", "income"] {
        let r = c
            .get(&format!("/api/costs/accountant/{file}?year=2024"))
            .await;
        assert_eq!(r.status, StatusCode::OK, "{file}: {}", r.text);
    }
    let limited = c.get("/api/costs/accountant/income?year=2024").await;
    assert_eq!(
        limited.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        limited.text
    );
    // Signed out: no export.
    let anon = common::get("/api/costs/accountant/income?year=2024")
        .send(&c.app)
        .await;
    assert_eq!(anon.status, StatusCode::UNAUTHORIZED);
}
