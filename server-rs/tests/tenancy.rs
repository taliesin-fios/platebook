// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Cross-account isolation over HTTP: the Rust port of
//! `server/test/tenancy.test.js`, widened to every route that takes an id.
//! (`rls.rs` proves the same at the database level, without the routes.)

mod common;

use axum::http::StatusCode;
use chef_server::db::{MIGRATOR, begin_tenant};
use common::{Chef, app, delete_json, get, post};
use serde_json::{Value, json};
use sqlx::PgPool;

struct Ids {
    client: i64,
    recipe: i64,
    session: i64,
    grocery_item: i64,
    template: i64,
    invoice: i64,
    intake: i64,
    quote: i64,
    expense: i64,
}

/// Account A builds a little of everything.
async fn build(a: &Chef) -> Ids {
    let id = |v: &Value| v["id"].as_i64().unwrap();
    let client = a
        .post(
            "/api/clients",
            json!({ "name": "Alpha Client", "email": "ac@example.com" }),
        )
        .await
        .body;
    let recipe = a
        .post(
            "/api/recipes",
            json!({ "name": "Alpha Stew", "ingredients": [{ "name": "onion", "qty_4_serving": "1" }] }),
        )
        .await
        .body;
    let session = a
        .post(
            "/api/sessions",
            json!({ "client_id": id(&client), "session_date": "2026-11-01", "service_fee": 200,
                    "recipe_ids": [id(&recipe)] }),
        )
        .await
        .body;
    let grocery = a
        .post(
            &format!("/api/sessions/{}/grocery/generate", id(&session)),
            json!({}),
        )
        .await
        .body;
    let template = a
        .post(
            "/api/templates",
            json!({ "name": "Weeknight", "recipe_ids": [id(&recipe)] }),
        )
        .await
        .body;
    let invoice = a
        .post(
            &format!("/api/invoices/from-session/{}", id(&session)),
            json!({}),
        )
        .await
        .body;
    let slug = a.get("/api/settings").await.body["slug"]
        .as_str()
        .unwrap()
        .to_string();
    let intake = post(
        "/api/intake",
        json!({ "slug": slug, "name": "Lead", "terms_accepted": true }),
    )
    .send(&a.app)
    .await
    .body;
    let quote = a
        .post(
            "/api/quotes",
            json!({ "client_id": id(&client), "event_name": "Alpha Dinner",
                    "inputs": { "guests": 8, "hourly_rate": 50, "labour_hours": 4,
                                "courses": [{ "name": "Main", "recipe_ids": [id(&recipe)],
                                              "food_cost_per_guest": 12 }] } }),
        )
        .await
        .body;
    let quote_invoice = a
        .post(&format!("/api/quotes/{}/invoice", id(&quote)), json!({}))
        .await;
    assert_eq!(
        quote_invoice.status,
        StatusCode::CREATED,
        "{}",
        quote_invoice.body
    );
    let expense = a
        .post(
            "/api/costs/expenses",
            json!({ "expense_date": "2026-11-01", "category": "equipment",
                    "description": "Alpha mixer", "amount": 349.99, "client_id": id(&client) }),
        )
        .await;
    assert_eq!(expense.status, StatusCode::CREATED, "{}", expense.body);
    Ids {
        expense: id(&expense.body),
        quote: id(&quote),
        client: id(&client),
        recipe: id(&recipe),
        session: id(&session),
        grocery_item: id(&grocery["items"][0]),
        template: id(&template),
        invoice: id(&invoice),
        intake: id(&intake),
    }
}

async fn two_chefs(pool: &PgPool) -> (Chef, Chef, Ids) {
    let app = app(pool.clone());
    let a = Chef::new(pool, &app, "Alpha Kitchen").await;
    let b = Chef::new(pool, &app, "Beta Kitchen").await;
    let ids = build(&a).await;
    (a, b, ids)
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn b_gets_404_for_every_id_of_a(pool: PgPool) {
    let (_, b, i) = two_chefs(&pool).await;
    let cases: Vec<(&str, String, Value)> = vec![
        ("GET", format!("/api/clients/{}", i.client), json!(null)),
        (
            "PUT",
            format!("/api/clients/{}", i.client),
            json!({ "name": "Hacked" }),
        ),
        ("DELETE", format!("/api/clients/{}", i.client), json!(null)),
        ("GET", format!("/api/recipes/{}", i.recipe), json!(null)),
        (
            "PUT",
            format!("/api/recipes/{}", i.recipe),
            json!({ "name": "Hacked" }),
        ),
        ("DELETE", format!("/api/recipes/{}", i.recipe), json!(null)),
        ("GET", format!("/api/sessions/{}", i.session), json!(null)),
        (
            "PUT",
            format!("/api/sessions/{}", i.session),
            json!({ "chef_notes": "x" }),
        ),
        (
            "DELETE",
            format!("/api/sessions/{}", i.session),
            json!(null),
        ),
        (
            "POST",
            format!("/api/sessions/{}/clone", i.session),
            json!({ "days_offset": 1 }),
        ),
        (
            "POST",
            format!("/api/sessions/{}/complete", i.session),
            json!({}),
        ),
        (
            "POST",
            format!("/api/sessions/{}/dishes", i.session),
            json!({ "recipe_ids": [] }),
        ),
        (
            "POST",
            format!("/api/sessions/{}/email-pdf", i.session),
            json!({ "pdf_base64": "JVBERi0=" }),
        ),
        (
            "GET",
            format!("/api/sessions/{}/grocery", i.session),
            json!(null),
        ),
        (
            "GET",
            format!("/api/sessions/{}/pdf", i.session),
            json!(null),
        ),
        (
            "GET",
            format!("/api/sessions/{}/grocery/pdf", i.session),
            json!(null),
        ),
        (
            "GET",
            format!("/api/sessions/{}/cook-day/pdf", i.session),
            json!(null),
        ),
        (
            "POST",
            format!("/api/sessions/{}/grocery/generate", i.session),
            json!({}),
        ),
        (
            "PUT",
            format!("/api/grocery/{}", i.grocery_item),
            json!({ "is_checked": true }),
        ),
        (
            "POST",
            format!("/api/sessions/from-template/{}", i.template),
            json!({}),
        ),
        (
            "PUT",
            format!("/api/templates/{}", i.template),
            json!({ "name": "Hacked" }),
        ),
        (
            "DELETE",
            format!("/api/templates/{}", i.template),
            json!(null),
        ),
        ("GET", format!("/api/invoices/{}", i.invoice), json!(null)),
        (
            "GET",
            format!("/api/invoices/{}/pdf", i.invoice),
            json!(null),
        ),
        (
            "PUT",
            format!("/api/invoices/{}", i.invoice),
            json!({ "status": "void" }),
        ),
        (
            "PUT",
            format!("/api/invoices/{}/payment", i.invoice),
            json!({ "paid_on": "2026-01-02", "payment_method": "cash" }),
        ),
        (
            "DELETE",
            format!("/api/invoices/{}", i.invoice),
            json!(null),
        ),
        (
            "POST",
            format!("/api/invoices/{}/email", i.invoice),
            json!({ "pdf_base64": "JVBERi0=" }),
        ),
        (
            "POST",
            format!("/api/invoices/from-session/{}", i.session),
            json!({}),
        ),
        (
            "POST",
            format!("/api/invoices/from-client/{}", i.client),
            json!({}),
        ),
        (
            "POST",
            format!("/api/intake/{}/convert", i.intake),
            json!({}),
        ),
        (
            "POST",
            format!("/api/intake/{}/resend-confirmation", i.intake),
            json!({}),
        ),
        ("DELETE", format!("/api/intake/{}", i.intake), json!(null)),
        (
            "POST",
            format!("/api/intake/{}/restore", i.intake),
            json!({}),
        ),
        (
            "GET",
            format!("/api/intake/{}/payments", i.intake),
            json!(null),
        ),
        (
            "GET",
            format!("/api/intake/{}/client-link", i.intake),
            json!(null),
        ),
        (
            "GET",
            format!("/api/invoices/{}/client-link", i.invoice),
            json!(null),
        ),
        (
            "GET",
            format!("/api/payments/status/{}", i.intake),
            json!(null),
        ),
        (
            "POST",
            "/api/payments/manual/action".into(),
            json!({ "intake_id": i.intake, "action": "mark_paid_offline" }),
        ),
        ("GET", format!("/api/quotes/{}", i.quote), json!(null)),
        (
            "PUT",
            format!("/api/quotes/{}", i.quote),
            json!({ "event_name": "Hacked", "inputs": { "guests": 1 } }),
        ),
        ("DELETE", format!("/api/quotes/{}", i.quote), json!(null)),
        ("GET", format!("/api/quotes/{}/pdf", i.quote), json!(null)),
        (
            "POST",
            format!("/api/quotes/{}/invoice", i.quote),
            json!({}),
        ),
        (
            "PUT",
            format!("/api/costs/expenses/{}", i.expense),
            json!({ "expense_date": "2026-11-02", "category": "other", "amount": 1 }),
        ),
        (
            "DELETE",
            format!("/api/costs/expenses/{}", i.expense),
            json!(null),
        ),
        (
            "POST",
            "/api/ai/suggest-menu".into(),
            json!({ "client_id": i.client }),
        ),
    ];
    for (method, uri, body) in cases {
        let res = match method {
            "GET" => b.get(&uri).await,
            "PUT" => b.put(&uri, body).await,
            "DELETE" => b.delete(&uri).await,
            _ => b.post(&uri, body).await,
        };
        // AI routes check the key before ownership (no key in tests → 503).
        let expected = if uri.starts_with("/api/ai") {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::NOT_FOUND
        };
        assert_eq!(res.status, expected, "{method} {uri}: {}", res.body);
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn b_cannot_restore_a_removed_recipe_of_a(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    let spare = a
        .post("/api/recipes", json!({ "name": "Alpha Spare" }))
        .await;
    let recipe = format!("/api/recipes/{}", spare.body["id"]);
    assert_eq!(a.delete(&recipe).await.status, StatusCode::OK);
    let res = b.post(&format!("{recipe}/restore"), json!({})).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND, "{}", res.body);
    // B's own restore path never reaches A's live recipe either.
    let live = b
        .post(&format!("/api/recipes/{}/restore", i.recipe), json!({}))
        .await;
    assert_eq!(live.status, StatusCode::NOT_FOUND, "{}", live.body);
    // Still removed for A, and A can restore it.
    let own = a.post(&format!("{recipe}/restore"), json!({})).await;
    assert_eq!(own.status, StatusCode::OK, "{}", own.body);
    assert_eq!(a.get(&recipe).await.status, StatusCode::OK);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn b_cannot_restore_a_removed_client_of_a(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    let client = format!("/api/clients/{}", i.client);
    assert_eq!(a.delete(&client).await.status, StatusCode::OK);
    let res = b.post(&format!("{client}/restore"), json!({})).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND, "{}", res.body);
    // Still removed for A, and A can restore it.
    assert_eq!(a.get(&client).await.status, StatusCode::NOT_FOUND);
    let own = a.post(&format!("{client}/restore"), json!({})).await;
    assert_eq!(own.status, StatusCode::OK, "{}", own.body);
    assert_eq!(a.get(&client).await.status, StatusCode::OK);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_data_is_intact_after_b_attempts_writes(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    b.put(
        &format!("/api/clients/{}", i.client),
        json!({ "name": "Hacked" }),
    )
    .await;
    b.delete(&format!("/api/sessions/{}", i.session)).await;
    b.put(
        &format!("/api/invoices/{}", i.invoice),
        json!({ "status": "void" }),
    )
    .await;
    b.post(
        "/api/payments/manual/action",
        json!({ "intake_id": i.intake, "action": "mark_paid_offline" }),
    )
    .await;
    assert_eq!(
        a.get(&format!("/api/clients/{}", i.client)).await.body["name"],
        "Alpha Client"
    );
    assert_eq!(
        a.get(&format!("/api/sessions/{}", i.session)).await.status,
        StatusCode::OK
    );
    assert_eq!(
        a.get(&format!("/api/invoices/{}", i.invoice)).await.body["status"],
        "draft"
    );
    assert_eq!(
        a.get(&format!("/api/payments/status/{}", i.intake))
            .await
            .body["payment_status"],
        "not_requested"
    );
    b.put(
        &format!("/api/quotes/{}", i.quote),
        json!({ "event_name": "Hacked", "inputs": { "guests": 1 } }),
    )
    .await;
    b.delete(&format!("/api/quotes/{}", i.quote)).await;
    let quote = a.get(&format!("/api/quotes/{}", i.quote)).await.body;
    assert_eq!(quote["event_name"], "Alpha Dinner");
    assert_eq!(quote["inputs"]["guests"], 8);
    let expense_url = format!("/api/costs/expenses/{}", i.expense);
    b.put(
        &expense_url,
        json!({ "expense_date": "2026-11-02", "category": "other", "amount": 1 }),
    )
    .await;
    b.delete(&expense_url).await;
    let mine = a.get("/api/costs/expenses?year=2026").await.body;
    assert_eq!(mine.as_array().unwrap().len(), 1, "{mine}");
    assert_eq!(mine[0]["description"], "Alpha mixer");
    assert_eq!(mine[0]["amount_cents"], 34999);
    assert_eq!(mine[0]["category"], "equipment");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn b_cannot_reference_a_records_in_its_own_writes(pool: PgPool) {
    let (_, b, i) = two_chefs(&pool).await;
    let r = b
        .post("/api/sessions", json!({ "client_id": i.client }))
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let own = b
        .post("/api/clients", json!({ "name": "Beta Client" }))
        .await
        .body;
    let r = b
        .post(
            "/api/sessions",
            json!({ "client_id": own["id"], "recipe_ids": [i.recipe] }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let s = b
        .post("/api/sessions", json!({ "client_id": own["id"] }))
        .await
        .body;
    let r = b
        .put(
            &format!("/api/sessions/{}", s["id"]),
            json!({ "client_id": i.client }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = b
        .post("/api/invoices", json!({ "client_id": i.client }))
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = b
        .post("/api/invoices", json!({ "session_id": i.session }))
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let t = b
        .post(
            "/api/templates",
            json!({ "name": "Sneaky", "recipe_ids": [i.recipe] }),
        )
        .await;
    assert_eq!(t.status, StatusCode::CREATED);
    assert_eq!(t.body["recipe_ids"], json!([]));
    let p = b
        .post(
            "/api/planner/ingredients",
            json!({ "recipe_ids": [i.recipe] }),
        )
        .await;
    assert_eq!(p.body["total_items"], 0);
    // Quotes: A's client or recipes can't go on B's quote, nor B's price preview.
    for body in [
        json!({ "client_id": i.client, "inputs": { "guests": 2 } }),
        json!({ "inputs": { "guests": 2, "courses": [{ "recipe_ids": [i.recipe] }] } }),
    ] {
        let r = b.post("/api/quotes", body.clone()).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{body}: {}", r.body);
    }
    let r = b
        .post(
            "/api/quotes/price",
            json!({ "inputs": { "guests": 2, "courses": [{ "recipe_ids": [i.recipe] }] } }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    let own_quote = b
        .post("/api/quotes", json!({ "inputs": { "guests": 2 } }))
        .await
        .body;
    let r = b
        .put(
            &format!("/api/quotes/{}", own_quote["id"]),
            json!({ "client_id": i.client, "inputs": { "guests": 2 } }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    // Expenses: A's client can't go on B's expense, new or edited.
    let expense = json!({ "expense_date": "2026-11-01", "category": "other", "amount": 5,
                          "client_id": i.client });
    let r = b.post("/api/costs/expenses", expense.clone()).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    let own_expense = b
        .post(
            "/api/costs/expenses",
            json!({ "expense_date": "2026-11-01", "category": "other", "amount": 5 }),
        )
        .await
        .body;
    let r = b
        .put(
            &format!("/api/costs/expenses/{}", own_expense["id"]),
            expense,
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    let pdf = b
        .get(&format!("/api/planner/pdf?recipe_ids={}", i.recipe))
        .await;
    assert_eq!(pdf.status, StatusCode::OK);
    let text = pdf_extract::extract_text_from_mem(&pdf.bytes).unwrap();
    assert!(text.contains("0 unique ingredients"), "{text}");
    assert!(
        !text.contains("Alpha"),
        "B's planner PDF shows A's recipe: {text}"
    );
    assert!(
        !text.contains("onion"),
        "B's planner PDF shows A's ingredient: {text}"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn lists_and_aggregates_only_show_own_rows(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    for url in [
        "/api/clients",
        "/api/recipes",
        "/api/sessions",
        "/api/invoices",
        "/api/intake",
        "/api/templates",
        "/api/quotes",
        "/api/costs/expenses?year=2026",
    ] {
        let mine = a.get(url).await.body;
        assert!(!mine.as_array().unwrap().is_empty(), "{url}");
        let theirs = b.get(url).await.body;
        assert_eq!(theirs, json!([]), "{url}: B sees A's rows");
    }
    let costs = b.get("/api/costs/summary").await.body;
    assert_eq!(costs["session_count"], 0);
    assert_eq!(costs["invoiced_total"], 0.0);
    assert_eq!(b.get("/api/costs/by-client").await.body, json!([]));
    assert_eq!(b.get("/api/costs/sessions?days=365").await.body, json!([]));
    let csv = b.get("/api/costs/export-csv").await;
    assert!(!csv.text.contains("Alpha"));
    // Give A revenue, costs and a deposit in 2025, so a leak would show in B's P&L.
    for (sql, id) in [
        (
            "UPDATE sessions SET session_date = '2025-06-10', ingredient_cost = 40,
                    miles_driven = 20 WHERE id = $1",
            i.session,
        ),
        (
            "UPDATE invoices SET status = 'paid', paid_at = '2025-06-12 12:00:00+00',
                    subtotal = 300, tax_amount = 30, total = 330 WHERE id = $1",
            i.invoice,
        ),
        (
            // A cake order: its materials count for A only.
            "INSERT INTO invoices (account_id, status, paid_at, materials_cost)
             SELECT account_id, 'paid', '2025-06-12 12:00:00+00', 7 FROM invoices WHERE id = $1",
            i.invoice,
        ),
        (
            // An other business expense: it counts for A only.
            "UPDATE business_expenses SET expense_date = '2025-06-20', amount_cents = 1250
              WHERE id = $1",
            i.expense,
        ),
        (
            "UPDATE client_intakes SET payment_status = 'paid', booking_fee_amount = 50,
                    booking_fee_paid_at = '2025-06-01 12:00:00+00' WHERE id = $1",
            i.intake,
        ),
    ] {
        sqlx::query(sql).bind(id).execute(&pool).await.unwrap();
    }
    let mine = a.get("/api/costs/pnl?year=2025").await.body;
    assert_eq!(mine["totals"]["revenue"], 300.0, "{mine}");
    assert_eq!(mine["totals"]["ingredient_costs"], 47.0);
    assert_eq!(mine["deposits_received"], 50.0);
    assert_eq!(mine["totals"]["other_expenses"], 12.5);
    assert_eq!(mine["totals"]["net"], 240.5, "300 - 47 - 12.50");
    let pnl = b.get("/api/costs/pnl?year=2025").await.body;
    assert_eq!(pnl["totals"]["revenue"], 0.0, "B sees A's revenue");
    assert_eq!(pnl["totals"]["ingredient_costs"], 0.0, "B sees A's costs");
    assert_eq!(pnl["totals"]["sales_tax"], 0.0);
    assert_eq!(pnl["deposits_received"], 0.0, "B sees A's deposits");
    assert_eq!(
        pnl["totals"]["other_expenses"], 0.0,
        "B sees A's other expenses"
    );
    assert_eq!(b.get("/api/costs/expenses?year=2025").await.body, json!([]));
    let pnl_csv = b.get("/api/costs/pnl/export-csv?year=2025").await.text;
    assert!(
        !pnl_csv.contains("300") && !pnl_csv.contains("\"47\""),
        "B's P&L CSV shows A's numbers: {pnl_csv}"
    );
    // The accountant export: A's files have A's rows, B's only their headers.
    for file in ["income", "expenses", "mileage", "quickbooks"] {
        let url = format!("/api/costs/accountant/{file}?year=2025");
        let mine = a.get(&url).await;
        assert_eq!(mine.status, StatusCode::OK, "{file}: {}", mine.text);
        assert!(mine.text.lines().count() > 1, "{file}: {}", mine.text);
        let theirs = b.get(&url).await;
        assert_eq!(theirs.status, StatusCode::OK, "{file}: {}", theirs.text);
        assert_eq!(
            theirs.text.lines().count(),
            1,
            "B's {file} export shows A's rows: {}",
            theirs.text
        );
    }

    let export = b.get("/api/settings/export").await.body;
    for table in [
        "clients",
        "recipes",
        "ingredients",
        "sessions",
        "session_dishes",
        "grocery_items",
        "session_templates",
        "client_intakes",
        "invoices",
        "invoice_line_items",
        "payment_events",
        "event_quotes",
        "business_expenses",
    ] {
        assert_eq!(export[table], json!([]), "export.{table}");
    }
    assert_eq!(export["account"]["id"], b.id);
    let _ = i;
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn mileage_rates_and_miles_stay_in_their_own_account(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    // A records miles with no rate set; then B sets a rate for that year.
    let url = format!("/api/sessions/{}", i.session);
    let s = a
        .put(
            &url,
            json!({ "session_date": "2025-06-10", "miles_driven": 30 }),
        )
        .await;
    assert_eq!(s.status, StatusCode::OK, "{}", s.body);
    // A's year with miles is listed for A only; B has no years and no rates.
    assert_eq!(
        a.get("/api/settings").await.body["mileage_years"],
        json!([2025])
    );
    let theirs = b.get("/api/settings").await.body;
    assert_eq!(theirs["mileage_years"], json!([]), "B sees A's years");
    assert_eq!(theirs["mileage_rates"], json!({}));
    let set = b
        .put("/api/settings", json!({ "mileage_rates": { "2025": 0.5 } }))
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    assert_eq!(set.body["mileage_rates"], json!({ "2025": 0.5 }));

    // B's rate isn't A's: A's settings and P&L are untouched.
    assert_eq!(
        a.get("/api/settings").await.body["mileage_rates"],
        json!({})
    );
    let pnl = a.get("/api/costs/pnl?year=2025").await.body;
    assert_eq!(pnl["totals"]["miles_without_rate"], 30.0, "{pnl}");
    assert_eq!(pnl["totals"]["mileage"], 0.0, "B's rate priced A's miles");
    assert_eq!(pnl["year_mileage_rate"], Value::Null);
    // A's own rate doesn't change B's.
    a.put("/api/settings", json!({ "mileage_rates": { "2025": 0.9 } }))
        .await;
    assert_eq!(
        b.get("/api/settings").await.body["mileage_rates"],
        json!({ "2025": 0.5 })
    );

    // B can't set miles on A's session, and sees none of A's miles.
    let theirs = b.put(&url, json!({ "miles_driven": 999 })).await;
    assert_eq!(theirs.status, StatusCode::NOT_FOUND);
    assert_eq!(a.get(&url).await.body["miles_driven"], 30.0);
    let pnl = b.get("/api/costs/pnl?year=2025").await.body;
    assert_eq!(pnl["totals"]["miles"], 0.0, "B sees A's miles");
    assert_eq!(pnl["totals"]["miles_without_rate"], 0.0);
    assert_eq!(pnl["year_mileage_rate"], 0.5);
    assert_eq!(
        b.get("/api/settings").await.body["mileage_years"],
        json!([]),
        "B's own rate doesn't list A's years"
    );
    let csv = b.get("/api/costs/pnl/export-csv?year=2025").await.text;
    assert!(
        !csv.contains("no mileage rate"),
        "B's CSV shows A's miles: {csv}"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn home_kitchen_limits_and_meals_stay_in_their_own_account(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    // A turns the limits on and records meals made in its home kitchen; A's
    // session is on 2026-11-01.
    let on = a
        .put(
            "/api/settings",
            json!({ "home_kitchen": { "enabled": true, "meals_per_day": 30,
                                      "meals_per_week": 90, "annual_sales": 1000 } }),
        )
        .await;
    assert_eq!(on.status, StatusCode::OK, "{}", on.body);
    let url = format!("/api/sessions/{}", i.session);
    let s = a
        .put(
            &url,
            json!({ "meals_served": 25, "prepared_at_home": true }),
        )
        .await;
    assert_eq!(s.status, StatusCode::OK, "{}", s.body);
    // A paid invoice (paid now) for A's year-to-date sales.
    let full = a.get(&format!("/api/invoices/{}", i.invoice)).await.body;
    let mut paid = full.clone();
    paid["status"] = json!("paid");
    let paid = a.put(&format!("/api/invoices/{}", i.invoice), paid).await;
    assert_eq!(paid.status, StatusCode::OK, "{}", paid.body);
    let mine = a.get("/api/home-kitchen/summary").await.body;
    assert!(mine["year_sales"].as_f64().unwrap() > 0.0, "{mine}");
    let mine = a
        .get("/api/home-kitchen/summary?date=2026-11-01")
        .await
        .body;
    assert_eq!(mine["day_meals"], 25, "{mine}");

    // B's settings and figures are its own.
    assert_eq!(
        b.get("/api/settings").await.body["home_kitchen"],
        Value::Null
    );
    let theirs = b.get("/api/home-kitchen/summary").await.body;
    assert_eq!(theirs["enabled"], false, "{theirs}");
    assert_eq!(theirs["limits"], Value::Null);
    assert_eq!(theirs["year_sales"], 0.0, "B sees A's sales");
    let theirs = b
        .get("/api/home-kitchen/summary?date=2026-11-01")
        .await
        .body;
    assert_eq!(theirs["day_meals"], 0, "B counts A's meals");
    assert_eq!(theirs["week_meals"], 0);
    // B can't name A's session to leave out, nor change its meals.
    let r = b
        .get(&format!(
            "/api/home-kitchen/summary?date=2026-11-01&exclude_session={}",
            i.session
        ))
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = b.put(&url, json!({ "meals_served": 999 })).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = b.put(&url, json!({ "prepared_at_home": false })).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let mine = a.get(&url).await.body;
    assert_eq!(mine["meals_served"], 25);
    assert_eq!(mine["prepared_at_home"], 1);
    // B's own limits don't change A's.
    b.put(
        "/api/settings",
        json!({ "home_kitchen": { "enabled": true, "meals_per_day": 5,
                                  "meals_per_week": 10, "annual_sales": 50 } }),
    )
    .await;
    assert_eq!(
        a.get("/api/settings").await.body["home_kitchen"]["meals_per_day"],
        30
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn per_account_uniqueness_and_numbering(pool: PgPool) {
    let (a, b, _) = two_chefs(&pool).await;
    assert_eq!(
        b.post("/api/templates", json!({ "name": "Weeknight" }))
            .await
            .status,
        StatusCode::CREATED
    );
    assert_eq!(
        a.post("/api/templates", json!({ "name": "Weeknight" }))
            .await
            .status,
        StatusCode::CONFLICT
    );
    b.put("/api/settings", json!({ "invoice_prefix": "bk" }))
        .await;
    let own = b
        .post("/api/clients", json!({ "name": "Numbered" }))
        .await
        .body;
    let inv = b
        .post(
            &format!("/api/invoices/from-client/{}", own["id"]),
            json!({}),
        )
        .await
        .body;
    let year = chrono::Utc::now().format("%Y");
    assert_eq!(inv["invoice_number"], format!("BK-{year}-0001"));
    let a_inv = a.get("/api/invoices").await.body;
    // A's own numbering is untouched: its session invoice, then its quote's.
    let mut a_numbers: Vec<&str> = a_inv
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["invoice_number"].as_str().unwrap())
        .collect();
    a_numbers.sort();
    assert_eq!(
        a_numbers,
        [format!("INV-{year}-0001"), format!("INV-{year}-0002")]
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_lands_with_the_slug_owner_and_tokens_dont_cross(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    // Signed in as another chef without a token: refused, like a stranger.
    assert_eq!(
        b.get(&format!("/api/intake/{}", i.intake)).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        b.put(
            &format!("/api/intake/{}", i.intake),
            json!({ "status": "booked" })
        )
        .await
        .status,
        StatusCode::UNAUTHORIZED
    );
    let beta = post(
        "/api/intake",
        json!({ "slug": "beta-kitchen", "name": "Beta Lead", "terms_accepted": true }),
    )
    .send(&b.app)
    .await
    .body;
    assert!(
        a.get("/api/intake")
            .await
            .body
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["name"] != "Beta Lead")
    );
    assert_eq!(b.get("/api/intake").await.body[0]["name"], "Beta Lead");
    // A's token for B's intake id doesn't verify.
    let a_token = chef_server::intake_token::make_token("test-intake-secret", i.intake);
    let crossed = get(format!("/api/intake/{}?token={a_token}", beta["id"]))
        .send(&b.app)
        .await;
    assert_eq!(crossed.status, StatusCode::FORBIDDEN);
    assert_eq!(
        post(
            "/api/intake",
            json!({ "slug": "nobody-here", "name": "X", "terms_accepted": true })
        )
        .send(&b.app)
        .await
        .status,
        StatusCode::NOT_FOUND
    );
}

/// Deleting an account removes every row it owns, and nothing of anyone else's.
#[sqlx::test(migrator = "MIGRATOR")]
async fn deleting_an_account_removes_only_its_own_data(pool: PgPool) {
    let (a, b, a_ids) = two_chefs(&pool).await;
    let b_ids = build(&b).await;
    let count = |sql: &'static str, id: i64| {
        let pool = pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(sql)
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    const TABLES: [&str; 11] = [
        "business_expenses",
        "event_quotes",
        "clients",
        "recipes",
        "sessions",
        "session_templates",
        "client_intakes",
        "invoices",
        "recipe_import_log",
        "payment_events",
        "settings",
    ];
    let owned = |account: i64| {
        let pool = pool.clone();
        async move {
            let mut total = 0;
            for t in TABLES {
                total += sqlx::query_scalar::<_, i64>(&format!(
                    "SELECT COUNT(*) FROM {t} WHERE account_id = $1"
                ))
                .bind(account)
                .fetch_one(&pool)
                .await
                .unwrap();
            }
            total
        }
    };
    let b_before = owned(b.id).await;
    assert!(owned(a.id).await > 0 && b_before > 0);

    // The wrong confirmation, or another chef's email, deletes nothing.
    for wrong in [
        json!({}),
        json!({ "confirm_email": "beta.kitchen@example.com" }),
    ] {
        let res = delete_json("/api/auth/account", wrong)
            .cookie(&a.cookie)
            .send(&a.app)
            .await;
        assert_eq!(res.status, StatusCode::BAD_REQUEST, "{}", res.text);
        assert_eq!(res.body["code"], "CONFIRMATION_MISMATCH");
    }
    assert!(owned(a.id).await > 0);

    let res = delete_json(
        "/api/auth/account",
        json!({ "confirm_email": " Alpha.Kitchen@Example.com " }),
    )
    .cookie(&a.cookie)
    .send(&a.app)
    .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    assert!(res.set_cookie().unwrap().starts_with("authToken=;"));

    // A's rows are gone, children included (they have no account_id).
    assert_eq!(owned(a.id).await, 0);
    assert_eq!(
        count("SELECT COUNT(*) FROM accounts WHERE id = $1", a.id).await,
        0
    );
    assert_eq!(
        count(
            "SELECT COUNT(*) FROM ingredients WHERE recipe_id = $1",
            a_ids.recipe
        )
        .await,
        0
    );
    assert_eq!(
        count(
            "SELECT COUNT(*) FROM grocery_items WHERE id = $1",
            a_ids.grocery_item
        )
        .await,
        0
    );
    assert_eq!(
        count(
            "SELECT COUNT(*) FROM invoice_line_items WHERE invoice_id = $1",
            a_ids.invoice
        )
        .await,
        0
    );
    // A's old cookie opens nothing.
    assert_eq!(a.get("/api/auth/me").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.get("/api/clients").await.status, StatusCode::UNAUTHORIZED);

    // B is untouched, down to the child rows.
    assert_eq!(owned(b.id).await, b_before);
    assert_eq!(
        b.get("/api/clients").await.body.as_array().unwrap().len(),
        1
    );
    assert!(
        count(
            "SELECT COUNT(*) FROM ingredients WHERE recipe_id = $1",
            b_ids.recipe
        )
        .await
            > 0
    );
    assert_eq!(
        b.get(&format!("/api/sessions/{}", b_ids.session))
            .await
            .status,
        StatusCode::OK
    );
    // B can't delete A's (already gone) account, or anyone's but its own:
    // the route has no id to point elsewhere.
}

/// DEFECTS P1-1: `/intake/<anything>` used to open account #1's booking form,
/// and a submission without a slug landed in account #1. Now an intake is
/// reachable only with its own signed token (or its owner's session), and
/// nothing falls back to account #1.
#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_ids_are_useless_without_their_own_token_and_nothing_defaults_to_account_1(
    pool: PgPool,
) {
    let (a, b, i) = two_chefs(&pool).await;
    assert_eq!(a.id, 1, "A must be account #1, the old fallback target");
    let intakes = || async {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM client_intakes")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let before = intakes().await;

    // B's own intake and its genuine token.
    let beta = post(
        "/api/intake",
        json!({ "slug": "beta-kitchen", "name": "Beta Lead", "terms_accepted": true }),
    )
    .send(&b.app)
    .await;
    assert_eq!(beta.status, StatusCode::CREATED);
    let b_token = beta.body["edit_token"].as_str().unwrap().to_string();
    let b_id = beta.body["id"].as_i64().unwrap();

    // Loading: A's id (and guesses around it) with no token, B's real token,
    // or a junk token never returns A's intake.
    for target in [
        i.intake.to_string(),
        (b_id + 1).to_string(),
        "999".to_string(),
        "abc".to_string(),
    ] {
        let bare = get(format!("/api/intake/{target}")).send(&b.app).await;
        assert_eq!(bare.status, StatusCode::UNAUTHORIZED, "{target}: no token");
        for token in [b_token.as_str(), "0.0000"] {
            let r = get(format!("/api/intake/{target}?token={token}"))
                .send(&b.app)
                .await;
            // 403 for a numeric id with a bad token; a non-numeric id never
            // reaches the route (401 from the auth middleware). Never data.
            let refused = [StatusCode::FORBIDDEN, StatusCode::UNAUTHORIZED];
            assert!(
                refused.contains(&r.status),
                "{target} with {token}: {}",
                r.status
            );
            assert!(!r.text.contains("Lead"), "{target}: {}", r.text);
            // Signed in as B doesn't help either.
            let signed_in = b.get(&format!("/api/intake/{target}?token={token}")).await;
            assert!(
                refused.contains(&signed_in.status),
                "{target}: {}",
                signed_in.status
            );
            assert!(
                !signed_in.text.contains("Lead"),
                "{target}: {}",
                signed_in.text
            );
        }
    }

    // Submitting to A's intake: an edit or a deposit checkout with B's token.
    let edit = b
        .put(
            &format!("/api/intake/{}?token={b_token}", i.intake),
            json!({ "name": "Hijacked", "allergens": ["peanuts"] }),
        )
        .await;
    assert_eq!(edit.status, StatusCode::FORBIDDEN);
    let checkout = b
        .post(
            &format!("/api/intake/{}/checkout?token={b_token}", i.intake),
            json!({}),
        )
        .await;
    assert_eq!(checkout.status, StatusCode::FORBIDDEN);
    let a_rows = a.get("/api/intake").await.body;
    assert_eq!(a_rows.as_array().unwrap().len(), 1);
    assert_eq!(a_rows[0]["name"], "Lead");

    // A new submission without a slug (what /intake/new and /intake/<id>
    // without a token used to send) is refused, not given to account #1.
    let orphan = post(
        "/api/intake",
        json!({ "name": "Okafor Household", "allergens": ["peanuts"], "terms_accepted": true }),
    )
    .send(&b.app)
    .await;
    assert_eq!(orphan.status, StatusCode::NOT_FOUND);
    assert_eq!(
        intakes().await,
        before + 1,
        "only B's own submission was stored"
    );
    assert_eq!(a.get("/api/intake").await.body.as_array().unwrap().len(), 1);

    // Account #1's booking profile is no longer served to anyone without a slug.
    let legacy = get("/api/settings/public").send(&b.app).await;
    assert_ne!(legacy.status, StatusCode::OK);
    assert!(!legacy.text.contains("Alpha"), "{}", legacy.text);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn database_backstop_when_a_query_forgets_its_filter(pool: PgPool) {
    // Routes filter by account explicitly; RLS is the backstop. Run the
    // unfiltered shape of the routes' lookups as B against A's ids.
    let (_, b, i) = two_chefs(&pool).await;
    let mut tx = begin_tenant(&pool, b.id).await.unwrap();
    for (sql, id) in [
        ("SELECT COUNT(*) FROM clients WHERE id = $1", i.client),
        ("SELECT COUNT(*) FROM recipes WHERE id = $1", i.recipe),
        (
            "SELECT COUNT(*) FROM ingredients WHERE recipe_id = $1",
            i.recipe,
        ),
        ("SELECT COUNT(*) FROM sessions WHERE id = $1", i.session),
        (
            "SELECT COUNT(*) FROM session_dishes WHERE session_id = $1",
            i.session,
        ),
        (
            "SELECT COUNT(*) FROM grocery_items WHERE id = $1",
            i.grocery_item,
        ),
        (
            "SELECT COUNT(*) FROM session_templates WHERE id = $1",
            i.template,
        ),
        ("SELECT COUNT(*) FROM invoices WHERE id = $1", i.invoice),
        (
            "SELECT COUNT(*) FROM invoice_line_items WHERE invoice_id = $1",
            i.invoice,
        ),
        (
            "SELECT COUNT(*) FROM client_intakes WHERE id = $1",
            i.intake,
        ),
    ] {
        let n: i64 = sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(n, 0, "{sql}");
    }
    // Unfiltered writes touch nothing either.
    for sql in [
        "UPDATE clients SET name = 'x' WHERE id = $1",
        "DELETE FROM sessions WHERE id = $1",
        "UPDATE invoices SET status = 'void' WHERE id = $1",
    ] {
        let id = match sql {
            s if s.contains("clients") => i.client,
            s if s.contains("sessions") => i.session,
            _ => i.invoice,
        };
        let n = sqlx::query(sql)
            .bind(id)
            .execute(&mut *tx)
            .await
            .unwrap()
            .rows_affected();
        assert_eq!(n, 0, "{sql}");
    }
    // And B can't attach A's recipe to its own session (composite FK + RLS check).
    let own_client: i64 =
        sqlx::query_scalar("INSERT INTO clients (account_id, name) VALUES ($1, 'B') RETURNING id")
            .bind(b.id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    let own_session: i64 = sqlx::query_scalar(
        "INSERT INTO sessions (account_id, client_id) VALUES ($1, $2) RETURNING id",
    )
    .bind(b.id)
    .bind(own_client)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let mut sp = sqlx::Acquire::begin(&mut *tx).await.unwrap();
    let attach = sqlx::query("INSERT INTO session_dishes (session_id, recipe_id) VALUES ($1, $2)")
        .bind(own_session)
        .bind(i.recipe)
        .execute(&mut *sp)
        .await;
    assert!(attach.is_err(), "B attached A's recipe");
    sp.rollback().await.unwrap();
    tx.rollback().await.unwrap();
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn ai_settings_and_keys_stay_with_their_account(pool: PgPool) {
    let (a, b, _) = two_chefs(&pool).await;
    let saved = a
        .put(
            "/api/ai/settings",
            json!({ "provider": "openai", "model": "gpt-a", "api_key": "sk-alpha-1111" }),
        )
        .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);

    // B sees none of it, and its own changes don't touch A's row.
    let seen = b.get("/api/ai/status").await.body;
    assert_eq!(seen["provider"], Value::Null);
    assert_eq!(seen["key_hint"], Value::Null);
    assert_eq!(seen["configured"], false);
    b.put(
        "/api/ai/settings",
        json!({ "provider": "mistral", "model": "m-b", "api_key": "sk-beta-2222" }),
    )
    .await;
    b.delete("/api/ai/settings").await;
    let mine = a.get("/api/ai/status").await.body;
    assert_eq!(mine["provider"], "openai");
    assert_eq!(mine["model"], "gpt-a");
    assert_eq!(mine["key_hint"], "1111");

    // A's encrypted key is bound to A: copied into B's row, it doesn't decrypt.
    let a_key: String =
        sqlx::query_scalar("SELECT ai_api_key_enc FROM settings WHERE account_id = $1")
            .bind(a.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    sqlx::query(
        "UPDATE settings SET ai_provider = 'openai', ai_model = 'gpt-a', ai_api_key_enc = $1
         WHERE account_id = $2",
    )
    .bind(&a_key)
    .bind(b.id)
    .execute(&pool)
    .await
    .unwrap();
    let stolen = b.get("/api/ai/status").await.body;
    assert_eq!(stolen["configured"], false);
    assert_eq!(stolen["key_unreadable"], true);
}

/// The allergen check reads only the caller's recipes and clients: the list's
/// detected allergens come from the account's own ingredients, and an
/// `allergen_acknowledged` override doesn't get past the ownership checks.
#[sqlx::test(migrator = "MIGRATOR")]
async fn allergen_checks_stay_inside_the_account(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    let cheese = a
        .post(
            "/api/recipes",
            json!({ "name": "Alpha Gratin", "ingredients": [{ "name": "gruyere cheese" }] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let a_list = a.get("/api/recipes").await.body;
    let gratin = a_list
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == cheese)
        .unwrap();
    assert_eq!(gratin["allergens"], json!(["Dairy"]));

    // B's own recipe of the same name has its own ingredients, so no allergens.
    b.post(
        "/api/recipes",
        json!({ "name": "Alpha Gratin", "ingredients": [{ "name": "potato" }] }),
    )
    .await;
    let b_list = b.get("/api/recipes").await.body;
    let b_list = b_list.as_array().unwrap();
    assert_eq!(b_list.len(), 1);
    assert_eq!(b_list[0]["allergens"], json!([]));

    // An override can't be used to save A's client or recipes from B.
    let own = b
        .post(
            "/api/clients",
            json!({ "name": "Beta Client", "allergens": ["Dairy"] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    for body in [
        json!({ "client_id": i.client, "allergen_acknowledged": true }),
        json!({ "client_id": own, "recipe_ids": [cheese], "allergen_acknowledged": true }),
    ] {
        let r = b.post("/api/sessions", body).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn cook_day_sheet_stays_inside_the_account(pool: PgPool) {
    let (a, b, i) = two_chefs(&pool).await;
    let url = format!("/api/sessions/{}/cook-day/pdf", i.session);
    // Another account's session: 404, and nothing of A's in the answer.
    let res = b.get(&url).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    assert!(!res.text.contains("Alpha"), "{}", res.text);
    assert_eq!(res.body["error"], "Session not found");
    // A's own session renders.
    let mine = a.get(&url).await;
    assert_eq!(mine.status, StatusCode::OK, "{}", mine.text);
    assert!(mine.bytes.starts_with(b"%PDF-"));

    // The shared lookup behind it returns nothing as B's tenant, even handed
    // A's account id (RLS is the backstop).
    let mut tx = begin_tenant(&pool, b.id).await.unwrap();
    for account in [b.id, a.id] {
        let sheet = chef_server::reminders::prep_sheet(&mut tx, i.session, account)
            .await
            .unwrap();
        assert!(sheet.is_none(), "B read A's session as account {account}");
    }
    tx.rollback().await.unwrap();
}
