// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Event quotes over HTTP: save, price, list, edit, the client's PDF, the
//! invoice draft (its lines, tax and materials cost, and Profit & Loss), and
//! what happens when that invoice or the quote is removed.
//! (Cross-account checks are in `tenancy.rs`; the pricing math has unit tests
//! in `src/quotes.rs`.)

mod common;

use axum::http::{StatusCode, header};
use chef_server::db::MIGRATOR;
use common::{Chef, app};
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, name: &str) -> Chef {
    Chef::new(pool, &app(pool.clone()), name).await
}

fn id(v: &Value) -> i64 {
    v["id"].as_i64().unwrap()
}

/// A 12-guest dinner: $18.75 of food a guest, 6 h at $45, plate rentals,
/// 20 miles at $0.70, 30% margin rounded up to $5, 18% service, 8.75% tax,
/// 25% deposit. (The same numbers as the unit test in src/quotes.rs.)
fn dinner(recipes: &[i64]) -> Value {
    json!({
        "guests": 12,
        "courses": [
            { "name": "Starter", "recipe_ids": recipes, "food_cost_per_guest": 4.5 },
            { "name": "Main", "recipe_ids": [], "food_cost_per_guest": 11.25 },
            { "name": "Dessert", "recipe_ids": [], "food_cost_per_guest": 3 },
        ],
        "labour_hours": 6, "hourly_rate": 45,
        "extras": [{ "description": "Plate rentals", "amount": 60 }],
        "travel_miles": 20, "travel_rate": 0.7,
        "margin_pct": 30, "price_per_guest": null, "round_to": 5,
        "service_fee_pct": 18, "tax_pct": 8.75,
        "deposit_mode": "percent", "deposit_value": 25,
    })
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_quote_is_saved_priced_listed_and_edited(pool: PgPool) {
    let c = chef(&pool, "Supper Club").await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Avery Host", "email": "avery@example.com" }),
        )
        .await
        .body;
    let soup = c
        .post("/api/recipes", json!({ "name": "Spring pea soup" }))
        .await
        .body;

    // The live preview saves nothing.
    let preview = c
        .post(
            "/api/quotes/price",
            json!({ "inputs": dinner(&[id(&soup)]) }),
        )
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.body);
    assert_eq!(preview.body["total_cents"], 100_442);
    assert_eq!(preview.body["per_guest_cents"], 6000);
    assert_eq!(c.get("/api/quotes").await.body, json!([]));

    let res = c
        .post(
            "/api/quotes",
            json!({ "client_id": id(&client), "event_name": "Spring supper",
                    "event_date": "2027-04-17", "message": "Valid for two weeks.",
                    "inputs": dinner(&[id(&soup)]) }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CREATED, "{}", res.body);
    let q = res.body;
    assert_eq!(q["status"], "draft");
    assert_eq!(q["client_name"], "Avery Host");
    assert_eq!(q["event_date"], "2027-04-17");
    assert_eq!(q["inputs"]["guests"], 12);
    assert_eq!(q["inputs"]["courses"][0]["recipe_ids"], json!([id(&soup)]));
    assert_eq!(
        q["recipes"],
        json!([{ "id": id(&soup), "name": "Spring pea soup" }])
    );
    let p = &q["pricing"];
    assert_eq!(p["cost_cents"], 49_500);
    assert_eq!(p["menu_cents"], 72_000);
    assert_eq!(p["service_fee_cents"], 12_960);
    assert_eq!(p["tax_cents"], 8_082);
    assert_eq!(p["total_cents"], 100_442);
    assert_eq!(p["deposit_cents"], 25_111);
    assert_eq!(p["margin_pct"], 31.3);
    assert_eq!(p["warnings"], json!([]));
    assert_eq!(q["invoice"], Value::Null);
    let url = format!("/api/quotes/{}", id(&q));

    let list = c.get("/api/quotes").await.body;
    assert_eq!(list[0]["id"], id(&q));
    assert_eq!(list[0]["total_cents"], 100_442);
    assert_eq!(list[0]["guests"], 12);
    assert_eq!(list[0]["client_name"], "Avery Host");
    let other = c
        .post("/api/clients", json!({ "name": "Someone Else" }))
        .await
        .body;
    let none = c
        .get(&format!("/api/quotes?client_id={}", id(&other)))
        .await
        .body;
    assert_eq!(none, json!([]));
    let mine = c
        .get(&format!("/api/quotes?client_id={}", id(&client)))
        .await
        .body;
    assert_eq!(mine.as_array().unwrap().len(), 1);

    // Edit: the chef's own price per guest, below cost, and mark it sent.
    let mut inputs = dinner(&[]);
    inputs["price_per_guest"] = json!(40);
    let res = c
        .put(
            &url,
            json!({ "client_id": id(&client), "event_name": "Spring supper", "status": "sent",
                    "event_date": "2027-04-17", "inputs": inputs }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["status"], "sent");
    assert_eq!(
        res.body["message"], "",
        "a full update clears what it leaves out"
    );
    assert_eq!(res.body["pricing"]["per_guest_cents"], 4000);
    assert_eq!(res.body["pricing"]["warnings"], json!(["below_cost"]));
    assert_eq!(res.body["recipes"], json!([]));
    // Status is kept when a save doesn't send it.
    let res = c
        .put(
            &url,
            json!({ "event_name": "Spring supper", "inputs": dinner(&[]) }),
        )
        .await;
    assert_eq!(res.body["status"], "sent");
    assert_eq!(res.body["client_id"], Value::Null);
    assert_eq!(c.get(&url).await.body["pricing"]["total_cents"], 100_442);

    // Removing a recipe later keeps its name on the quote.
    let res = c.put(&url, json!({ "inputs": dinner(&[id(&soup)]) })).await;
    assert_eq!(res.status, StatusCode::OK);
    c.delete(&format!("/api/recipes/{}", id(&soup))).await;
    assert_eq!(
        c.get(&url).await.body["recipes"][0]["name"],
        "Spring pea soup"
    );

    let del = c.delete(&url).await;
    assert_eq!(del.status, StatusCode::OK, "{}", del.body);
    assert_eq!(c.get(&url).await.status, StatusCode::NOT_FOUND);
    assert_eq!(c.delete(&url).await.status, StatusCode::NOT_FOUND);
}

/// A stored quote that can no longer be read or priced is listed without its
/// guests and total; the rest of the list still loads.
#[sqlx::test(migrator = "MIGRATOR")]
async fn one_unpriceable_quote_does_not_break_the_list(pool: PgPool) {
    let c = chef(&pool, "Broken Row Kitchen").await;
    let good = c
        .post(
            "/api/quotes",
            json!({ "event_name": "Good one", "inputs": dinner(&[]) }),
        )
        .await;
    assert_eq!(good.status, StatusCode::CREATED, "{}", good.body);
    let bad = c
        .post(
            "/api/quotes",
            json!({ "event_name": "Bad one", "inputs": dinner(&[]) }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::CREATED, "{}", bad.body);
    sqlx::query("UPDATE event_quotes SET inputs = '{\"guests\": \"lots\"}' WHERE id = $1")
        .bind(id(&bad.body))
        .execute(&pool)
        .await
        .unwrap();

    let list = c.get("/api/quotes").await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.body);
    let rows = list.body.as_array().unwrap();
    assert_eq!(rows.len(), 2, "{}", list.body);
    let row = |name: &str| rows.iter().find(|r| r["event_name"] == name).unwrap();
    assert_eq!(row("Good one")["total_cents"], 100_442);
    assert_eq!(row("Good one")["guests"], 12);
    assert_eq!(row("Bad one")["id"], id(&bad.body));
    assert_eq!(row("Bad one")["total_cents"], Value::Null);
    assert_eq!(row("Bad one")["guests"], Value::Null);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn quote_writes_are_validated(pool: PgPool) {
    let c = chef(&pool, "Supper Club").await;
    let ok = json!({ "inputs": { "guests": 4 } });
    assert_eq!(c.post("/api/quotes", ok).await.status, StatusCode::CREATED);
    // (body, what the error names, whether the price preview refuses it too)
    for (body, needle, in_inputs) in [
        (json!({}), "inputs", true),
        (json!({ "inputs": { "guests": 0 } }), "guests", true),
        (
            json!({ "inputs": { "guests": 4, "margin_pct": 120 } }),
            "margin_pct",
            true,
        ),
        (
            json!({ "inputs": { "guests": 4 }, "status": "won" }),
            "status",
            false,
        ),
        (
            json!({ "inputs": { "guests": 4 }, "event_date": "next week" }),
            "event_date",
            false,
        ),
        (
            json!({ "inputs": { "guests": 4 }, "event_name": "x".repeat(201) }),
            "event_name",
            false,
        ),
        (
            json!({ "inputs": { "guests": 4 }, "client_id": 999_999 }),
            "Client not found",
            false,
        ),
        (
            json!({ "inputs": { "guests": 4 }, "client_id": "abc" }),
            "Client not found",
            false,
        ),
        (
            json!({ "inputs": { "guests": 4, "courses": [{ "recipe_ids": [999_999] }] } }),
            "Recipe not found",
            true,
        ),
        (
            json!({ "inputs": { "guests": 10_000, "price_per_guest": 100_000 } }),
            "more than",
            true,
        ),
    ] {
        let res = c.post("/api/quotes", body.clone()).await;
        assert_eq!(res.status, StatusCode::BAD_REQUEST, "{body}: {}", res.body);
        assert_eq!(res.body["code"], "VALIDATION_ERROR");
        assert!(
            res.body["error"].as_str().unwrap().contains(needle),
            "{body}: {}",
            res.body
        );
        let preview = c.post("/api/quotes/price", body.clone()).await;
        let want = if in_inputs {
            StatusCode::BAD_REQUEST
        } else {
            StatusCode::OK
        };
        assert_eq!(preview.status, want, "preview {body}: {}", preview.body);
    }
    assert_eq!(c.get("/api/quotes").await.body.as_array().unwrap().len(), 1);
    assert_eq!(c.get("/api/quotes/abc").await.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn the_invoice_draft_matches_the_quote_and_counts_in_pnl(pool: PgPool) {
    let c = chef(&pool, "Supper Club").await;
    c.put(
        "/api/settings",
        json!({ "business_name": "Supper Club", "chef_name": "Jo Chef" }),
    )
    .await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Avery Host", "email": "avery@example.com",
                                      "phone": "555-0100" }),
        )
        .await
        .body;
    let q = c
        .post(
            "/api/quotes",
            json!({ "client_id": id(&client), "event_name": "Spring supper",
                    "event_date": "2027-04-17", "inputs": dinner(&[]) }),
        )
        .await
        .body;
    let make = format!("/api/quotes/{}/invoice", id(&q));

    let res = c.post(&make, json!({})).await;
    assert_eq!(res.status, StatusCode::CREATED, "{}", res.body);
    assert_eq!(res.body["created"], true);
    let inv = &res.body["invoice"];
    assert_eq!(inv["status"], "draft");
    assert_eq!(inv["client_id"], id(&client));
    assert_eq!(inv["client_name"], "Avery Host");
    assert_eq!(inv["client_email"], "avery@example.com");
    assert_eq!(inv["business_name"], "Supper Club");
    assert_eq!(inv["session_id"], Value::Null);
    assert_eq!(inv["session_date_label"], "Saturday, April 17, 2027");
    assert_eq!(inv["subtotal"], 923.6);
    assert_eq!(inv["tax_rate"], 8.75);
    assert_eq!(inv["tax_amount"], 80.82);
    assert_eq!(inv["total"], 1004.42, "the quote's total");
    // Food $225 + rentals $60; labour and travel are not materials.
    assert_eq!(inv["materials_cost"], 285.0);
    let notes = inv["internal_notes"].as_str().unwrap();
    assert!(
        notes.contains("Spring supper") && notes.contains("Deposit to ask: $251.11"),
        "{notes}"
    );
    let lines: Vec<(String, f64, f64, f64)> = inv["line_items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            (
                l["description"].as_str().unwrap().to_string(),
                l["quantity"].as_f64().unwrap(),
                l["unit_price"].as_f64().unwrap(),
                l["amount"].as_f64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        lines,
        vec![
            (
                "Spring supper: 3-course menu, per guest".into(),
                12.0,
                60.0,
                720.0
            ),
            ("Service fee (18%)".into(), 1.0, 129.6, 129.6),
            ("Plate rentals".into(), 1.0, 60.0, 60.0),
            ("Travel (20 mi at $0.70 a mile)".into(), 1.0, 14.0, 14.0),
        ]
    );
    let invoice_id = inv["id"].as_i64().unwrap();
    let quote = c.get(&format!("/api/quotes/{}", id(&q))).await.body;
    assert_eq!(quote["invoice"]["id"], invoice_id);
    assert_eq!(quote["invoice"]["status"], "draft");
    assert_eq!(quote["invoice"]["replaceable"], false);

    // A second press (or a double click) gets the same draft.
    let again = c.post(&make, json!({})).await;
    assert_eq!(again.status, StatusCode::OK);
    assert_eq!(again.body["created"], false);
    assert_eq!(again.body["invoice"]["id"], invoice_id);
    let twice = c
        .concurrently(3, || common::post(make.clone(), json!({})))
        .await;
    assert!(twice.iter().all(|r| r.body["invoice"]["id"] == invoice_id));
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invoices")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(n, 1);

    // Paid: Profit & Loss subtracts the materials from the revenue.
    let year: i32 = sqlx::query_scalar(
        "UPDATE invoices SET status = 'paid', paid_at = now() WHERE id = $1
         RETURNING EXTRACT(YEAR FROM now() AT TIME ZONE 'UTC')::int",
    )
    .bind(invoice_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let pnl = c.get(&format!("/api/costs/pnl?year={year}")).await.body;
    assert_eq!(pnl["totals"]["revenue"], 923.6, "{pnl}");
    assert_eq!(pnl["totals"]["ingredient_costs"], 285.0);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn removing_the_invoice_or_the_quote_keeps_the_other(pool: PgPool) {
    let c = chef(&pool, "Supper Club").await;
    let q = c
        .post("/api/quotes", json!({ "inputs": dinner(&[]) }))
        .await
        .body;
    let quote = format!("/api/quotes/{}", id(&q));
    let make = format!("{quote}/invoice");

    // A draft invoice can be deleted; the quote forgets it and can make another.
    let first = c.post(&make, json!({})).await.body["invoice"]["id"]
        .as_i64()
        .unwrap();
    let del = c.delete(&format!("/api/invoices/{first}")).await;
    assert_eq!(del.status, StatusCode::OK, "{}", del.body);
    assert_eq!(c.get(&quote).await.body["invoice"], Value::Null);
    let second = c.post(&make, json!({})).await;
    assert_eq!(second.status, StatusCode::CREATED);
    let second = second.body["invoice"]["id"].as_i64().unwrap();
    assert_ne!(second, first);

    // A voided one stays linked, but a new draft can be made.
    let void = c
        .put(
            &format!("/api/invoices/{second}"),
            json!({ "status": "void" }),
        )
        .await;
    assert_eq!(void.status, StatusCode::OK, "{}", void.body);
    assert_eq!(c.get(&quote).await.body["invoice"]["replaceable"], true);
    let third = c.post(&make, json!({})).await;
    assert_eq!(third.status, StatusCode::CREATED);
    let third = third.body["invoice"]["id"].as_i64().unwrap();

    // Deleting the quote leaves its invoice.
    assert_eq!(c.delete(&quote).await.status, StatusCode::OK);
    assert_eq!(
        c.get(&format!("/api/invoices/{third}")).await.status,
        StatusCode::OK
    );

    // A quote with no price can't make an invoice.
    let free = c
        .post("/api/quotes", json!({ "inputs": { "guests": 3 } }))
        .await
        .body;
    let res = c
        .post(&format!("/api/quotes/{}/invoice", id(&free)), json!({}))
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST, "{}", res.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn clearing_sample_data_keeps_quotes(pool: PgPool) {
    let c = chef(&pool, "Supper Club").await;
    let sample = c
        .post("/api/onboarding/seed", json!({ "sample_client": true }))
        .await;
    assert!(sample.status.is_success(), "{}", sample.body);
    let client: i64 = sqlx::query_scalar("SELECT id FROM clients WHERE is_sample LIMIT 1")
        .fetch_one(&pool)
        .await
        .unwrap();
    let q = c
        .post(
            "/api/quotes",
            json!({ "client_id": client, "inputs": dinner(&[]) }),
        )
        .await
        .body;
    let inv = c
        .post(&format!("/api/quotes/{}/invoice", id(&q)), json!({}))
        .await;
    assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
    let res = c.delete("/api/settings/clear-sample").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let q = c.get(&format!("/api/quotes/{}", id(&q))).await.body;
    assert_eq!(q["client_id"], Value::Null);
    assert_eq!(q["invoice"], Value::Null);
    assert_eq!(q["pricing"]["total_cents"], 100_442);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn the_quote_pdf_shows_the_menu_and_prices_but_no_costs(pool: PgPool) {
    let c = chef(&pool, "Ignored").await;
    c.put(
        "/api/settings",
        json!({ "business_name": "Saffron & Thyme", "chef_name": "Rosa Diaz",
                "website": "saffronthyme.example", "booking_terms": "Deposits are non-refundable." }),
    )
    .await;
    let client = c
        .post("/api/clients", json!({ "name": "Avery Host" }))
        .await
        .body;
    let soup = c
        .post("/api/recipes", json!({ "name": "Spring pea soup" }))
        .await
        .body;
    let q = c
        .post(
            "/api/quotes",
            json!({ "client_id": id(&client), "event_name": "Spring supper", "event_date": "2027-04-17",
                    "message": "#strong[Thank you] $x$", "inputs": dinner(&[id(&soup)]) }),
        )
        .await
        .body;
    let res = c.get(&format!("/api/quotes/{}/pdf", id(&q))).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    assert_eq!(res.headers[header::CONTENT_TYPE], "application/pdf");
    let disposition = res.headers[header::CONTENT_DISPOSITION].to_str().unwrap();
    assert!(
        disposition.contains("quote-spring-supper-2027-04-17.pdf"),
        "{disposition}"
    );
    if let Ok(dir) = std::env::var("PDF_OUT_DIR") {
        std::fs::write(std::path::Path::new(&dir).join("quote.pdf"), &res.bytes).unwrap();
    }
    let text = pdf_extract::extract_text_from_mem(&res.bytes).unwrap();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    for want in [
        "Saffron & Thyme",
        "Rosa Diaz",
        "Spring supper",
        "Saturday, April 17, 2027",
        "12 guests",
        "Avery Host",
        "Starter",
        "Spring pea soup",
        "Service fee (18%)",
        "Plate rentals",
        "Tax (8.75%)",
        "$1004.42",
        "$83.70 a guest",
        "Deposit to book",
        "$251.11",
        "$753.31",
        "#strong[Thank you] $x$",
        "Deposits are non-refundable.",
        "Made with Menustead",
    ] {
        assert!(text.contains(want), "missing {want:?} in {text}");
    }
    // The chef's costs stay off the client's copy.
    for secret in ["$495.00", "$225.00", "$270.00", "margin", "profit", "11.25"] {
        assert!(
            !text.to_lowercase().contains(&secret.to_lowercase()),
            "{secret:?} leaked: {text}"
        );
    }
}
