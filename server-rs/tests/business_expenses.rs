// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Other business expenses over HTTP (/api/costs/expenses): add, list by
//! year or months, edit, delete, validation; Profit & Loss takes them off
//! net; the accountant export lists the same ones, so its totals equal the
//! P&L's for the same months; the data export, clearing sample data and
//! deleting the account. Cross-account checks are in `tenancy.rs`; the body
//! parsing has unit tests in `src/routes/expenses.rs`.

mod common;

use std::str::FromStr;

use axum::http::StatusCode;
use chef_server::db::MIGRATOR;
use common::{Chef, app, delete_json};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, name: &str) -> Chef {
    Chef::new(pool, &app(pool.clone()), name).await
}

fn id(v: &Value) -> i64 {
    v["id"].as_i64().unwrap()
}

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or_else(|_| panic!("not a number: {s:?}"))
}

/// A JSON number as a Decimal.
fn num(v: &Value) -> Decimal {
    dec(&v.as_f64().unwrap_or_else(|| panic!("{v}")).to_string())
}

async fn add(c: &Chef, body: Value) -> Value {
    let r = c.post("/api/costs/expenses", body.clone()).await;
    assert_eq!(r.status, StatusCode::CREATED, "{body}: {}", r.body);
    r.body
}

/// CSV rows after the header (every field quoted, CRLF ends; no embedded
/// line breaks in these tests' rows).
fn csv_rows(text: &str) -> Vec<Vec<String>> {
    text.split("\r\n")
        .skip(1)
        .filter(|l| !l.is_empty())
        .map(|l| {
            l.trim_matches('"')
                .split("\",\"")
                .map(|f| f.replace("\"\"", "\""))
                .collect()
        })
        .collect()
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn expenses_are_added_listed_edited_and_deleted(pool: PgPool) {
    let c = chef(&pool, "Ledger Kitchen").await;
    let bo = c
        .post("/api/clients", json!({ "name": "Bo Chen" }))
        .await
        .body;
    let mixer = add(
        &c,
        json!({ "expense_date": "2025-03-10", "category": "equipment",
                "description": "Stand mixer\r\nfor cakes", "amount": "349.99",
                "client_id": id(&bo) }),
    )
    .await;
    assert_eq!(mixer["expense_date"], "2025-03-10");
    assert_eq!(mixer["category"], "equipment");
    assert_eq!(mixer["description"], "Stand mixer for cakes", "one line");
    assert_eq!(mixer["amount_cents"], 34999);
    assert_eq!(mixer["client_id"], id(&bo));
    assert_eq!(mixer["client_name"], "Bo Chen");
    assert_eq!(mixer["counted"], true);
    assert!(mixer["created_at"].as_str().unwrap().len() == 19);
    let insurance = add(
        &c,
        json!({ "expense_date": "2025-01-05", "category": "insurance", "amount": 120 }),
    )
    .await;
    assert_eq!(insurance["description"], "");
    assert_eq!(insurance["client_id"], Value::Null);
    add(
        &c,
        json!({ "expense_date": "2024-12-31", "category": "software", "amount": 10 }),
    )
    .await;

    // A year, newest first; a month range; another year.
    let list = c.get("/api/costs/expenses?year=2025").await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.body);
    let ids: Vec<i64> = list.body.as_array().unwrap().iter().map(id).collect();
    assert_eq!(ids, vec![id(&mixer), id(&insurance)]);
    let jan = c
        .get("/api/costs/expenses?year=2025&from_month=1&to_month=1")
        .await
        .body;
    assert_eq!(jan.as_array().unwrap().len(), 1);
    assert_eq!(jan[0]["id"], insurance["id"]);
    let dec2024 = c
        .get("/api/costs/expenses?year=2024&from_month=12")
        .await
        .body;
    assert_eq!(dec2024.as_array().unwrap().len(), 1);
    for bad in [
        "/api/costs/expenses?year=1999",
        "/api/costs/expenses?year=2025&from_month=13",
        "/api/costs/expenses?year=2025&from_month=5&to_month=4",
    ] {
        assert_eq!(c.get(bad).await.status, StatusCode::BAD_REQUEST, "{bad}");
    }

    // Edit replaces every field.
    let url = format!("/api/costs/expenses/{}", id(&mixer));
    let r = c
        .put(
            &url,
            json!({ "expense_date": "2025-04-01", "category": "supplies",
                    "description": "Cake boxes", "amount": 45.5 }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["category"], "supplies");
    assert_eq!(r.body["amount_cents"], 4550);
    assert_eq!(r.body["client_id"], Value::Null, "client cleared");
    assert_eq!(r.body["expense_date"], "2025-04-01");
    // A refused edit changes nothing.
    let r = c
        .put(
            &url,
            json!({ "expense_date": "2025-04-01", "category": "food", "amount": 1 }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let list = c.get("/api/costs/expenses?year=2025").await.body;
    assert_eq!(list[0]["category"], "supplies");

    // Delete, then it's gone; a second delete or edit is a 404.
    let r = c.delete(&url).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["success"], true);
    assert_eq!(c.delete(&url).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        c.put(
            &url,
            json!({ "expense_date": "2025-04-01", "category": "other", "amount": 1 })
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        c.delete("/api/costs/expenses/not-a-number").await.status,
        StatusCode::NOT_FOUND
    );
    let list = c.get("/api/costs/expenses?year=2025").await.body;
    assert_eq!(list.as_array().unwrap().len(), 1);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn bad_expenses_are_refused_and_nothing_is_stored(pool: PgPool) {
    let c = chef(&pool, "Strict Kitchen").await;
    let good = json!({ "expense_date": "2025-03-10", "category": "marketing", "amount": 25 });
    let with = |k: &str, v: Value| {
        let mut b = good.clone();
        b[k] = v;
        b
    };
    for (body, field) in [
        (json!({}), "expense_date"),
        (with("expense_date", json!("March 10")), "expense_date"),
        (with("expense_date", json!("2101-01-01")), "expense_date"),
        (with("category", json!("groceries")), "category"),
        (with("category", Value::Null), "category"),
        (with("amount", json!(0)), "amount"),
        (with("amount", json!(-10)), "amount"),
        (with("amount", json!("ten")), "amount"),
        (with("amount", json!(1_000_000.01)), "amount"),
        (with("amount", Value::Null), "amount"),
        (with("description", json!(["x"])), "description"),
        (with("description", json!("x".repeat(201))), "description"),
        (with("client_id", json!(999_999)), "Client"),
        (with("client_id", json!("abc")), "Client"),
    ] {
        let r = c.post("/api/costs/expenses", body.clone()).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{body}: {}", r.body);
        assert_eq!(r.body["code"], "VALIDATION_ERROR", "{body}");
        assert!(
            r.body["error"].as_str().unwrap().contains(field),
            "{body}: {}",
            r.body
        );
    }
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM business_expenses")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
    // The table refuses a negative amount and an unknown category on its own.
    let account = c.id;
    for sql in [
        "INSERT INTO business_expenses (account_id, expense_date, category, amount_cents)
         VALUES ($1, '2025-01-01', 'other', -1)",
        "INSERT INTO business_expenses (account_id, expense_date, category, amount_cents)
         VALUES ($1, '2025-01-01', 'food', 1)",
    ] {
        let err = sqlx::query(sql)
            .bind(account)
            .execute(&pool)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514"),
            "{sql}"
        );
    }
}

/// The P&L of `year` summed over months `from..=to`: other expenses, net.
async fn pnl_months(c: &Chef, year: i32, from: usize, to: usize) -> (Decimal, Decimal, Decimal) {
    let r = c.get(&format!("/api/costs/pnl?year={year}")).await.body;
    let months = &r["months"].as_array().unwrap()[from - 1..to];
    let col = |k: &str| months.iter().map(|m| num(&m[k])).sum::<Decimal>();
    (col("other_expenses"), col("ingredient_costs"), col("net"))
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn profit_and_loss_takes_them_off_net_and_the_export_totals_match(pool: PgPool) {
    let c = chef(&pool, "Books Kitchen").await;
    let bo = c
        .post("/api/clients", json!({ "name": "Bo Chen" }))
        .await
        .body;
    // A session with $40 of ingredients in March, paid $300.
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": id(&bo), "session_date": "2024-03-10", "ingredient_cost": 40 }),
        )
        .await
        .body;
    let inv = c
        .post(
            "/api/invoices",
            json!({ "client_id": id(&bo), "session_id": id(&s), "status": "sent",
                    "line_items": [{ "quantity": 1, "unit_price": 300 }] }),
        )
        .await
        .body;
    sqlx::query(
        "UPDATE invoices SET status = 'paid', paid_at = '2024-03-15 12:00:00+00' WHERE id = $1",
    )
    .bind(id(&inv))
    .execute(&pool)
    .await
    .unwrap();
    for (date, category, what, amount) in [
        ("2024-03-01", "insurance", "Liability cover", "129.99"),
        ("2024-03-31", "equipment", "Mixer", "0.01"),
        ("2024-04-01", "software", "Booking app", "15"),
        ("2024-12-31", "permits_licenses", "", "50"),
        // Not 2024.
        ("2023-12-31", "other", "Last year", "999"),
        ("2025-01-01", "other", "Next year", "999"),
        // Not yet: after today.
        ("2099-06-01", "other", "Far future", "999"),
    ] {
        add(
            &c,
            json!({ "expense_date": date, "category": category, "description": what,
                    "amount": amount, "client_id": id(&bo) }),
        )
        .await;
    }

    let r = c.get("/api/costs/pnl?year=2024").await.body;
    let mar = &r["months"][2];
    assert_eq!(mar["other_expenses"], 130.0, "{mar}");
    assert_eq!(mar["ingredient_costs"], 40.0, "ingredients stay apart");
    assert_eq!(mar["net"], 130.0, "300 - 40 - 130");
    assert_eq!(mar["net_after_mileage"], 130.0);
    assert_eq!(r["months"][3]["other_expenses"], 15.0);
    assert_eq!(r["months"][3]["net"], -15.0);
    assert_eq!(r["months"][11]["other_expenses"], 50.0);
    assert_eq!(
        r["months"][0]["other_expenses"], 0.0,
        "2023's isn't January's"
    );
    assert_eq!(r["totals"]["other_expenses"], 195.0);
    assert_eq!(r["totals"]["net"], 65.0, "300 - 40 - 195");
    assert_eq!(r["totals"]["net_after_mileage"], 65.0);
    let future = c.get("/api/costs/pnl?year=2099").await.body;
    assert_eq!(
        future["totals"]["other_expenses"], 0.0,
        "not counted before its date"
    );
    let listed = c.get("/api/costs/expenses?year=2099").await.body;
    assert_eq!(
        listed[0]["counted"], false,
        "listed, marked not counted yet"
    );

    // The P&L CSV: the old columns where they were, Other Expenses last.
    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await.text;
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(
        lines[0],
        "Month,Revenue,Ingredient Costs,Net,Sales Tax Collected,Invoices Paid,Sessions,Miles,Mileage,Net After Mileage,Other Expenses"
    );
    assert_eq!(
        lines[3],
        "\"March 2024\",\"300\",\"40\",\"130\",\"0\",\"1\",\"1\",\"0\",\"0\",\"130\",\"130\""
    );
    assert_eq!(
        lines[13],
        "\"Total 2024\",\"300\",\"40\",\"65\",\"0\",\"1\",\"1\",\"0\",\"0\",\"65\",\"195\""
    );

    // The accountant export, for the year and for month ranges: its expense
    // rows sum to the P&L's costs plus other expenses, and income less
    // expenses in the QuickBooks file is the P&L's net (no sales tax here).
    // (Nine CSV downloads with the one above: the account's limit is ten.)
    let mut files = std::collections::HashMap::new();
    for (from, to) in [(1, 12), (3, 3), (4, 12), (1, 2)] {
        let q = format!("year=2024&from_month={from}&to_month={to}");
        let (other, ingredients, net) = pnl_months(&c, 2024, from, to).await;
        let expenses = csv_rows(
            &c.get(&format!("/api/costs/accountant/expenses?{q}"))
                .await
                .text,
        );
        let sum: Decimal = expenses.iter().map(|r| dec(&r[5])).sum();
        assert_eq!(sum, ingredients + other, "{q}: {expenses:?}");
        let business: Decimal = expenses
            .iter()
            .filter(|r| r[1] != "Ingredients" && r[1] != "Materials")
            .map(|r| dec(&r[5]))
            .sum();
        assert_eq!(business, other, "{q}");
        let qb = csv_rows(
            &c.get(&format!("/api/costs/accountant/quickbooks?{q}"))
                .await
                .text,
        );
        let qb_sum: Decimal = qb.iter().map(|r| dec(&r[2])).sum();
        assert_eq!(qb_sum, net, "{q}: {qb:?}");
        files.insert((from, to), (expenses, qb));
    }
    let (year, _) = &files[&(1, 12)];
    assert_eq!(
        *year,
        vec![
            vec![
                "2024-03-01",
                "Insurance",
                "Liability cover",
                "Bo Chen",
                "",
                "129.99"
            ],
            vec![
                "2024-03-10",
                "Ingredients",
                "Ingredients for a session",
                "Bo Chen",
                "",
                "40.00"
            ],
            vec!["2024-03-31", "Equipment", "Mixer", "Bo Chen", "", "0.01"],
            vec![
                "2024-04-01",
                "Software",
                "Booking app",
                "Bo Chen",
                "",
                "15.00"
            ],
            vec![
                "2024-12-31",
                "Permits & licenses",
                "Permits & licenses",
                "Bo Chen",
                "",
                "50.00"
            ],
        ]
    );
    let (_, qb) = &files[&(4, 12)];
    assert_eq!(
        *qb,
        vec![
            vec!["01/04/2024", "Booking app, Bo Chen", "-15.00"],
            vec!["31/12/2024", "Permits & licenses, Bo Chen", "-50.00"],
        ]
    );
    let (_, qb) = &files[&(1, 2)];
    assert!(qb.is_empty(), "{qb:?}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn descriptions_are_defused_in_the_export(pool: PgPool) {
    let c = chef(&pool, "Safe Kitchen").await;
    add(
        &c,
        json!({ "expense_date": "2024-02-01", "category": "marketing",
                "description": "=HYPERLINK(\"http://example.test\")\t\u{7}flyers", "amount": 20 }),
    )
    .await;
    let expenses = csv_rows(&c.get("/api/costs/accountant/expenses?year=2024").await.text);
    assert_eq!(
        expenses[0][2],
        "'=HYPERLINK(\"http://example.test\") flyers"
    );
    let qb = csv_rows(
        &c.get("/api/costs/accountant/quickbooks?year=2024")
            .await
            .text,
    );
    assert_eq!(qb[0][1], "'=HYPERLINK(\"http://example.test\") flyers");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn bidirectional_controls_are_dropped_from_descriptions(pool: PgPool) {
    let c = chef(&pool, "Plain Kitchen").await;
    let e = add(
        &c,
        json!({ "expense_date": "2024-03-01", "category": "supplies",
                "description": "\u{2067}Cake\u{202E} boxes\u{200F}\u{2069}", "amount": 12 }),
    )
    .await;
    assert_eq!(e["description"], "Cake boxes");
    let r = c
        .put(
            &format!("/api/costs/expenses/{}", id(&e)),
            json!({ "expense_date": "2024-03-01", "category": "supplies",
                    "description": "Ribbon\u{202D}\u{061C}\u{200E}", "amount": 12 }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["description"], "Ribbon");
    let expenses = csv_rows(&c.get("/api/costs/accountant/expenses?year=2024").await.text);
    assert_eq!(expenses[0][2], "Ribbon");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn an_expense_keeps_a_removed_client_when_edited(pool: PgPool) {
    let c = chef(&pool, "Loyal Kitchen").await;
    let bo = c.post("/api/clients", json!({ "name": "Bo" })).await.body;
    let body = json!({ "expense_date": "2024-04-01", "category": "equipment",
                       "description": "Chafing dish", "amount": 80, "client_id": id(&bo) });
    let e = add(&c, body.clone()).await;
    let gone = c.delete(&format!("/api/clients/{}", id(&bo))).await;
    assert!(gone.status.is_success(), "{}", gone.body);
    // The editor sends the same client back: still saved, still named.
    let mut edited = body;
    edited["amount"] = json!(85);
    let r = c
        .put(&format!("/api/costs/expenses/{}", id(&e)), edited)
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["client_id"], id(&bo));
    assert_eq!(r.body["client_name"], "Bo");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn the_data_export_sample_clearing_and_account_deletion_include_them(pool: PgPool) {
    let c = chef(&pool, "Archive Kitchen").await;
    let bo = c.post("/api/clients", json!({ "name": "Bo" })).await.body;
    let e = add(
        &c,
        json!({ "expense_date": "2025-05-05", "category": "vehicle", "description": "Tyres",
                "amount": 400, "client_id": id(&bo) }),
    )
    .await;
    let export = c.get("/api/settings/export").await.body;
    let rows = export["business_expenses"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], e["id"]);
    assert_eq!(rows[0]["expense_date"], "2025-05-05");
    assert_eq!(rows[0]["category"], "vehicle");
    assert_eq!(rows[0]["description"], "Tyres");
    assert_eq!(rows[0]["amount_cents"], 40000);
    assert_eq!(rows[0]["client_id"], bo["id"]);

    // Clearing sample data keeps the expense without the sample client.
    sqlx::query("UPDATE clients SET is_sample = true WHERE id = $1")
        .bind(id(&bo))
        .execute(&pool)
        .await
        .unwrap();
    let r = c.delete("/api/settings/clear-sample").await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    let list = c.get("/api/costs/expenses?year=2025").await.body;
    assert_eq!(list[0]["id"], e["id"]);
    assert_eq!(list[0]["client_id"], Value::Null);

    // Deleting the account removes them.
    let email: String = sqlx::query_scalar("SELECT email FROM accounts WHERE id = $1")
        .bind(c.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let res = delete_json("/api/auth/account", json!({ "confirm_email": email }))
        .cookie(&c.cookie)
        .send(&c.app)
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM business_expenses")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}
