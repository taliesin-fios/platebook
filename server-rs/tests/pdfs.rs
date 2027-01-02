// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! The server-rendered PDFs: each endpoint answers `application/pdf` whose
//! text carries the session / invoice / planner data and the chef's settings.

mod common;

use axum::http::{StatusCode, header};
use chef_server::db::MIGRATOR;
use common::{Chef, TestResponse, app};
use serde_json::{Value, json};
use sqlx::PgPool;

/// A valid 1×1 PNG.
const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/// The PDF's text with whitespace collapsed (extraction splits lines).
fn pdf_text(res: &TestResponse) -> String {
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    assert_eq!(res.headers[header::CONTENT_TYPE], "application/pdf");
    assert!(res.bytes.starts_with(b"%PDF-"), "not a PDF");
    if let Ok(dir) = std::env::var("PDF_OUT_DIR") {
        // Handy for eyeballing: PDF_OUT_DIR=/tmp/pdfs cargo test --test pdfs
        let name = disposition(res)
            .rsplit('"')
            .nth(1)
            .unwrap_or("out.pdf")
            .to_string();
        std::fs::write(std::path::Path::new(&dir).join(name), &res.bytes).unwrap();
    }
    let text = pdf_extract::extract_text_from_mem(&res.bytes).expect("extract text");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn disposition(res: &TestResponse) -> String {
    res.headers[header::CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .to_string()
}

struct Fixture {
    chef: Chef,
    session: i64,
    invoice: i64,
    recipes: Vec<i64>,
}

async fn fixture(pool: &PgPool) -> Fixture {
    let app = app(pool.clone());
    let chef = Chef::new(pool, &app, "Ignored").await;
    let res = chef
        .put(
            "/api/settings",
            json!({ "business_name": "Saffron & Thyme", "website": "saffronthyme.example",
                    "chef_name": "Rosa Diaz", "email": "rosa@saffronthyme.example",
                    "logo_base64": PNG }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let id = |v: &Value| v["id"].as_i64().unwrap();
    let client = chef
        .post(
            "/api/clients",
            json!({ "name": "Morgan Lee", "email": "morgan@example.com",
                    "allergens": ["Peanuts", "Shellfish"] }),
        )
        .await
        .body;
    let lasagna = chef
        .post(
            "/api/recipes",
            json!({ "name": "Beef Lasagna", "ingredients": [
                { "name": "Ground beef", "qty_4_serving": "1 lb", "qty_6_serving": "1.5 lb", "store_section": "Meat & Seafood" },
                { "name": "Onion", "qty_4_serving": "1", "qty_6_serving": "1.5", "store_section": "Produce" }
            ] }),
        )
        .await
        .body;
    let curry = chef
        .post(
            "/api/recipes",
            json!({ "name": "Panang Curry", "ingredients": [
                { "name": "Onion", "qty_4_serving": "2", "qty_6_serving": "3", "store_section": "Produce" },
                { "name": "Coconut milk", "qty_4_serving": "1 can", "qty_6_serving": "2 can", "store_section": "Canned & Jarred" }
            ] }),
        )
        .await
        .body;
    let session = chef
        .post(
            "/api/sessions",
            json!({ "client_id": id(&client), "session_date": "2026-03-15", "serving_size": 6,
                    "service_fee": 250, "chef_notes": "Use the blue containers",
                    "recipe_ids": [id(&lasagna), id(&curry)] }),
        )
        .await
        .body;
    let invoice = chef
        .post(
            &format!("/api/invoices/from-session/{}", id(&session)),
            json!({}),
        )
        .await
        .body;
    // Line items with exact cents, tax, a note and a multi-line address.
    let res = chef
        .put(
            &format!("/api/invoices/{}", id(&invoice)),
            json!({ "issue_date": "2026-03-16", "due_date": "2026-03-30", "tax_rate": 8.25,
                    "client_name": "Morgan Lee", "client_address": "12 Elm St\nSpringfield",
                    "business_name": "Saffron & Thyme",
                    "message": "Thank you for your business!",
                    "line_items": [
                        { "description": "Meal Prep Session", "quantity": 1, "unit_price": 250, "amount": 250 },
                        { "description": "Groceries", "quantity": 1, "unit_price": 87.35, "amount": 87.35 }
                    ] }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    Fixture {
        chef,
        session: id(&session),
        invoice: id(&invoice),
        recipes: vec![id(&lasagna), id(&curry)],
    }
}

fn assert_has(text: &str, wants: &[&str]) {
    for want in wants {
        assert!(text.contains(want), "missing {want:?} in {text}");
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn meal_plan_pdf(pool: PgPool) {
    let f = fixture(&pool).await;
    let res = f
        .chef
        .get(&format!("/api/sessions/{}/pdf", f.session))
        .await;
    let t = pdf_text(&res);
    assert_has(
        &t,
        &[
            "SAFFRON & THYME",
            "Morgan Lee — Weekly Meals",
            "Sunday, March 15, 2026",
            "Serves 6",
            "Beef Lasagna",
            "Panang Curry",
            "Allergies on file: Peanuts, Shellfish.",
            "No ingredient in these dishes matched them.",
            "Prepared with care by your chef",
            "saffronthyme.example",
        ],
    );
    assert!(!t.contains("planned to avoid"), "{t}");
    // DEFECTS P1-3: nothing the chef didn't enter. Reheating, freezing,
    // "use by" and storage advice used to be guessed from dish names and the
    // session date.
    for invented in [
        "Oven 325",
        "splash of water",
        "Stovetop",
        "Reheat",
        "reheat",
        "Use by",
        "FREEZE",
        "Freezer",
        "Storage",
        "41°F",
        "yogurt",
        "cucumber",
        "3 months",
    ] {
        assert!(!t.contains(invented), "{invented:?} in {t}");
    }
    assert_eq!(
        disposition(&res),
        "attachment; filename=\"meal-plan-morgan-lee-2026-03-15.pdf\""
    );
    assert_eq!(res.headers[header::CACHE_CONTROL], "no-store");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn grocery_pdf_generated_and_stored(pool: PgPool) {
    let f = fixture(&pool).await;
    let uri = format!("/api/sessions/{}/grocery/pdf", f.session);
    // No stored list yet: generated on the fly, like GET .../grocery.
    let t = pdf_text(&f.chef.get(&uri).await);
    assert_has(
        &t,
        &[
            "Shopping List — Morgan Lee",
            "Chef Notes",
            "Use the blue containers",
            "Produce",
            "Ground beef",
            // Serves 6 from 4-serving recipes: 1.5 × the base amounts (the
            // fixture's old "6-serving" column said 2 cans, which is ignored).
            "Coconut milk — 1 1/2 cans",
            "Beef Lasagna: 1 1/2 lb",
            "Prepared Sunday, March 15, 2026",
        ],
    );
    f.chef
        .post(
            &format!("/api/sessions/{}/grocery/generate", f.session),
            json!({}),
        )
        .await;
    let res = f.chef.get(&uri).await;
    assert_has(&pdf_text(&res), &["Coconut milk", "Beef Lasagna"]);
    assert_eq!(
        disposition(&res),
        "attachment; filename=\"grocery-morgan-lee-2026-03-15.pdf\""
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn invoice_pdf(pool: PgPool) {
    let f = fixture(&pool).await;
    let inv = f
        .chef
        .get(&format!("/api/invoices/{}", f.invoice))
        .await
        .body;
    let res = f
        .chef
        .get(&format!("/api/invoices/{}/pdf", f.invoice))
        .await;
    let t = pdf_text(&res);
    let number = inv["invoice_number"].as_str().unwrap();
    // The letter-spaced label extracts as "I N V O I C E".
    assert!(t.replace(' ', "").contains("INVOICE"), "{t}");
    assert_has(
        &t,
        &[
            "Saffron & Thyme",
            number,
            "Issued: March 16, 2026",
            "Due: March 30, 2026",
            "BILL TO",
            "Morgan Lee",
            "12 Elm St",
            "Springfield",
            "Meal Prep Session",
            "$250.00",
            "$87.35",
            "Subtotal $337.35",
            "Tax (8.25%) $27.83",
            "Total Due $365.18",
            "Thank you for your business!",
        ],
    );
    assert_eq!(
        disposition(&res),
        format!("attachment; filename=\"invoice-{number}.pdf\"")
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn planner_pdf(pool: PgPool) {
    let f = fixture(&pool).await;
    let ids = f
        .recipes
        .iter()
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let res = f
        .chef
        .get(&format!(
            "/api/planner/pdf?recipe_ids={ids}&serving_size=8&date=2026-04-02"
        ))
        .await;
    let t = pdf_text(&res);
    assert_has(
        &t,
        &[
            "SAFFRON & THYME",
            "Menu Planner — Ingredient List",
            "April 2, 2026",
            "Serves 8",
            "Recipes: Beef Lasagna, Panang Curry",
            "unique ingredients · 2 recipes",
            "Onion",
            "Coconut milk",
            "Generated April 2, 2026",
        ],
    );
    assert_eq!(
        disposition(&res),
        "attachment; filename=\"planner-2026-04-02.pdf\""
    );
    let none = f.chef.get("/api/planner/pdf?recipe_ids=").await;
    assert_eq!(none.status, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn falls_back_to_app_name_without_a_business_name(pool: PgPool) {
    let f = fixture(&pool).await;
    f.chef
        .put("/api/settings", json!({ "business_name": "" }))
        .await;
    let t = pdf_text(
        &f.chef
            .get(&format!("/api/sessions/{}/pdf", f.session))
            .await,
    );
    assert!(t.contains("MENUSTEAD"), "{t}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pdfs_need_auth_and_are_rate_limited_per_account(pool: PgPool) {
    let f = fixture(&pool).await;
    let anon = common::get(format!("/api/sessions/{}/pdf", f.session))
        .send(&f.chef.app)
        .await;
    assert_eq!(anon.status, StatusCode::UNAUTHORIZED);

    // Use up the window directly; the next download is refused.
    sqlx::query(
        "INSERT INTO rate_limit_hits (bucket, key, window_start, hits)
         VALUES ('acct.pdf', $1, now(), 60)",
    )
    .bind(format!("acct:{}", f.chef.id))
    .execute(&pool)
    .await
    .unwrap();
    let res = f
        .chef
        .get(&format!("/api/invoices/{}/pdf", f.invoice))
        .await;
    assert_eq!(res.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(res.body["code"], "RATE_LIMITED");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn meal_plan_pdf_does_not_claim_unchecked_avoidance(pool: PgPool) {
    let app = app(pool.clone());
    let chef = Chef::new(&pool, &app, "Allergen PDF Kitchen").await;
    let seed = chef
        .post("/api/onboarding/seed", json!({ "starter_library": true }))
        .await;
    assert_eq!(seed.status, StatusCode::OK, "{}", seed.body);
    let lasagna = chef
        .get("/api/recipes")
        .await
        .body
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == "Roasted Vegetable Lasagna")
        .and_then(|r| r["id"].as_i64())
        .unwrap();
    let client = chef
        .post(
            "/api/clients",
            json!({ "name": "Dana", "allergens": ["Dairy", "Gluten"] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    // The chef saw the warning and kept the dish anyway.
    let session = chef
        .post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "2026-03-15",
                    "recipe_ids": [lasagna], "allergen_acknowledged": true }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
    let res = chef
        .get(&format!("/api/sessions/{}/pdf", session.body["id"]))
        .await;
    let t = pdf_text(&res);
    assert_has(
        &t,
        &[
            "Allergies on file: Dairy, Gluten.",
            "Contains Dairy: Roasted Vegetable Lasagna.",
            "Contains Gluten: Roasted Vegetable Lasagna.",
        ],
    );
    assert!(!t.contains("planned to avoid"), "{t}");
    assert!(!t.contains("No ingredient in these dishes matched"), "{t}");
}

/// A client whose name and notes are full of Typst markup, on a session with
/// a fee and costs, and a dish that contains one of their allergens.
async fn cook_day_fixture(pool: &PgPool) -> (Chef, i64) {
    let app = app(pool.clone());
    let chef = Chef::new(pool, &app, "Ignored").await;
    let res = chef
        .put(
            "/api/settings",
            json!({ "business_name": "Saffron & Thyme", "website": "saffronthyme.example",
                    "timezone": "America/Los_Angeles" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let id = |v: &Value| v["id"].as_i64().unwrap();
    let client = chef
        .post(
            "/api/clients",
            json!({ "name": "#strong[Pat] *Lee* $x$", "phone": "(555) 010-2030",
                    "email": "pat@example.com",
                    "address": "12 Elm St #4, Springfield", "parking_notes": "Gate code *1234*, park on _Oak_",
                    "allergens": ["Peanuts", "Shellfish", "Kiwi"],
                    "dietary_styles": ["Pescatarian"], "disliked_foods": "Cilantro <b>",
                    "dietary_notes": "No raw onion @ all" }),
        )
        .await;
    assert_eq!(client.status, StatusCode::CREATED, "{}", client.body);
    let satay = chef
        .post(
            "/api/recipes",
            json!({ "name": "Peanut Satay", "category": "Entrée", "prep_time_min": 20, "cook_time_min": 15,
                    "cost_per_serving": 4.25, "ingredients": [
                { "name": "peanut butter", "qty_4_serving": "1 cup", "qty_6_serving": "1.5 cup",
                  "store_section": "Pantry & Dry Goods" }
            ] }),
        )
        .await
        .body;
    let soup = chef
        .post(
            "/api/recipes",
            json!({ "name": "Carrot Soup", "ingredients": [
                { "name": "Carrots", "qty_4_serving": "2 lb", "qty_6_serving": "3 lb", "store_section": "Produce" }
            ] }),
        )
        .await
        .body;
    let session = chef
        .post(
            "/api/sessions",
            json!({ "client_id": id(&client.body), "session_date": "2026-03-15", "session_time": "14:30",
                    "session_window_hours": 3, "serving_size": 6,
                    "service_fee": 425, "ingredient_cost": 87.35,
                    "chef_notes": "Use the blue containers = [#] \\ done",
                    "recipe_ids": [id(&satay), id(&soup)], "allergen_acknowledged": true }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
    (chef, id(&session.body))
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn cook_day_sheet_pdf(pool: PgPool) {
    let (chef, session) = cook_day_fixture(&pool).await;
    let res = chef
        .get(&format!("/api/sessions/{session}/cook-day/pdf"))
        .await;
    let t = pdf_text(&res);
    assert_has(
        &t,
        &[
            "SAFFRON & THYME",
            "Sunday, March 15, 2026 · 2:30 PM",
            "3 hours on site",
            "Times are America/Los Angeles time",
            "Serves 6",
            // The allergy banner, as the meal plan computes it.
            "ALLERGIES: Peanuts, Shellfish, Kiwi",
            "contains Peanuts: Peanut Satay.",
            "Not checked against the ingredients: Kiwi.",
            "Diet: Pescatarian",
            "Avoid: Cilantro <b>",
            "Dietary notes: No raw onion @ all",
            // Where and who.
            "12 Elm St #4, Springfield",
            "Gate code *1234*, park on _Oak_",
            "(555) 010-2030",
            "Use the blue containers = [#] \\ done",
            // Menu with servings and the recipe's times.
            "6 servings each",
            "Peanut Satay",
            "Entrée · Prep 20 min · Cook 15 min",
            "Carrot Soup",
            // Grocery checklist, scaled to 6.
            "Grocery checklist",
            "Produce",
            "Carrots",
            "3 lb",
            "peanut butter",
            "saffronthyme.example",
        ],
    );
    // Typst markup in the client's name renders as the text it is.
    assert!(t.contains("#strong[Pat] *Lee* $x$"), "{t}");
    // No fee, cost, price or margin anywhere.
    for money in [
        "$4", "$8", "425", "87.35", "4.25", "Margin", "margin", "Fee", "fee", "Cost", "Price",
        "price",
    ] {
        assert!(!t.contains(money), "{money:?} in {t}");
    }
    // Nor the client's email (the sheet is for the kitchen).
    assert!(!t.contains("pat@example.com"), "{t}");
    assert_eq!(
        disposition(&res),
        "attachment; filename=\"cook-day-2026-03-15-strong-pat-lee-x.pdf\""
    );
    assert_eq!(res.headers[header::CACHE_CONTROL], "no-store");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn cook_day_sheet_with_nothing_on_file(pool: PgPool) {
    let app = app(pool.clone());
    let chef = Chef::new(&pool, &app, "Plain Kitchen").await;
    let client = chef
        .post("/api/clients", json!({ "name": "Sam" }))
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let session = chef
        .post("/api/sessions", json!({ "client_id": client }))
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let res = chef
        .get(&format!("/api/sessions/{session}/cook-day/pdf"))
        .await;
    let t = pdf_text(&res);
    assert_has(
        &t,
        &[
            "Cook-day sheet — Sam",
            "No date set",
            "No allergies on file",
            "No address, phone or notes on file.",
            "No dishes on this session yet.",
        ],
    );
    // No time zone set: nothing claimed about one.
    assert!(!t.contains("Times are"), "{t}");
    assert_eq!(
        disposition(&res),
        "attachment; filename=\"cook-day-undated-sam.pdf\""
    );
    // Not a session id, and not signed in.
    assert_eq!(
        chef.get("/api/sessions/abc/cook-day/pdf").await.status,
        StatusCode::NOT_FOUND
    );
    let anon = common::get(format!("/api/sessions/{session}/cook-day/pdf"))
        .send(&chef.app)
        .await;
    assert_eq!(anon.status, StatusCode::UNAUTHORIZED);
}
