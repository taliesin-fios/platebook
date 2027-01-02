// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Route-group tests for the ported data routes: settings, onboarding,
//! public profile, clients, recipes, templates, sessions, grocery, planner,
//! costs, invoices. (Intake, payments, AI and email live in
//! `integrations.rs`; cross-account checks in `tenancy.rs`.)

mod common;

use std::collections::HashMap;

use axum::http::StatusCode;
use chef_server::db::MIGRATOR;
use common::{Chef, app, get, post, put};
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, name: &str) -> Chef {
    Chef::new(pool, &app(pool.clone()), name).await
}

/// A client + recipe + session with that recipe; returns (client, recipe, session).
async fn basics(c: &Chef) -> (i64, i64, i64) {
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "email": "jo@example.com" }),
        )
        .await;
    assert_eq!(client.status, StatusCode::CREATED, "{}", client.body);
    let recipe = c
        .post(
            "/api/recipes",
            json!({ "name": "Stew", "prep_time_min": 10, "cook_time_min": 50,
                    "ingredients": [{ "name": "onion", "qty_4_serving": "1 1/2 cups" },
                                    { "name": "stock", "qty_4_serving": "2 cups", "store_section": "Canned & Jarred" }] }),
        )
        .await;
    assert_eq!(recipe.status, StatusCode::CREATED, "{}", recipe.body);
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-03",
                    "service_fee": 200, "ingredient_cost": 50,
                    "recipe_ids": [recipe.body["id"]] }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
    (
        client.body["id"].as_i64().unwrap(),
        recipe.body["id"].as_i64().unwrap(),
        session.body["id"].as_i64().unwrap(),
    )
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn settings_round_trip_validation_and_public_profile(pool: PgPool) {
    let c = chef(&pool, "Policy Kitchen").await;
    let s = c.get("/api/settings").await;
    assert_eq!(s.status, StatusCode::OK);
    assert_eq!(s.body["business_name"], "Policy Kitchen");
    assert_eq!(s.body["slug"], "policy-kitchen");
    assert_eq!(s.body["ai_configured"], false);
    assert_eq!(s.body["service_types"], json!([]));

    let put = c
        .put(
            "/api/settings",
            json!({ "deposit_cents": 7500.4, "cancellation_hours": 72, "booking_terms": " Be nice. ",
                    "service_types": ["Weekly meal prep"], "invoice_prefix": "bk-2!",
                    "default_session_window": 3.5 }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK, "{}", put.body);
    assert_eq!(put.body["deposit_cents"], 7500);
    assert_eq!(put.body["booking_terms"], "Be nice.");
    assert_eq!(put.body["invoice_prefix"], "BK2");
    assert_eq!(put.body["default_session_window"], 3.5);
    assert_eq!(put.body["service_types"], json!(["Weekly meal prep"]));
    assert!(put.body["updated_at"].as_str().unwrap().len() == 19);

    for bad in [
        json!({ "deposit_cents": -5 }),
        json!({ "email": "nope" }),
        json!({ "service_types": "x" }),
        json!({ "logo_base64": "http://evil/x.png" }),
        json!({ "business_name": "x".repeat(121) }),
    ] {
        let r = c.put("/api/settings", bad.clone()).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
    }
    assert_eq!(
        c.put("/api/settings", json!({ "cancellation_hours": 9999 }))
            .await
            .body["error"],
        "cancellation_hours must be between 0 and 720"
    );

    let public = get("/api/public/policy-kitchen/settings")
        .send(&c.app)
        .await;
    assert_eq!(public.status, StatusCode::OK);
    assert_eq!(public.body["deposit_cents"], 7500);
    assert_eq!(public.body["payments_mode"], "manual");
    assert!(public.body.get("email").is_none());
    assert!(public.body.get("phone").is_none());
    let missing = get("/api/public/nobody/settings").send(&c.app).await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.body["error"], "Chef not found");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn cake_pricing_defaults_round_trip_and_stay_private(pool: PgPool) {
    let c = chef(&pool, "Crumb Studio").await;
    assert_eq!(
        c.get("/api/settings").await.body["cake_pricing"],
        Value::Null
    );

    let put = c
        .put(
            "/api/settings",
            json!({ "cake_pricing": { "hourly_rate": 28.5, "margin_pct": 35,
                    "serving_style": "wedding", "round_to": 5, "extra": true } }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK, "{}", put.body);
    assert_eq!(
        put.body["cake_pricing"],
        json!({ "hourly_rate": 28.5, "margin_pct": 35.0, "serving_style": "wedding", "round_to": 5 })
    );
    // Other settings are untouched, and a later save of other fields keeps it.
    assert_eq!(put.body["business_name"], "Crumb Studio");
    let other = c
        .put("/api/settings", json!({ "cancellation_hours": 24 }))
        .await;
    assert_eq!(other.body["cake_pricing"]["hourly_rate"], 28.5);

    let bad = c
        .put(
            "/api/settings",
            json!({ "cake_pricing": { "margin_pct": 120 } }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad.body["error"],
        "cake_pricing.margin_pct must be a number between 0 and 90"
    );
    assert_eq!(
        c.get("/api/settings").await.body["cake_pricing"]["margin_pct"],
        35.0
    );

    // The public profile never shows it.
    let public = get("/api/public/crumb-studio/settings").send(&c.app).await;
    assert_eq!(public.status, StatusCode::OK);
    assert!(public.body.get("cake_pricing").is_none());

    // null clears it.
    let cleared = c
        .put("/api/settings", json!({ "cake_pricing": null }))
        .await;
    assert_eq!(cleared.body["cake_pricing"], Value::Null);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn onboarding_seed_is_idempotent_and_clear_sample_cascades(pool: PgPool) {
    let c = chef(&pool, "Seed Kitchen").await;
    let first = c
        .post(
            "/api/onboarding/seed",
            json!({ "starter_library": true, "sample_client": true }),
        )
        .await;
    assert_eq!(first.status, StatusCode::OK);
    assert!(first.body["library"]["recipes"].as_u64().unwrap() > 10);
    assert_eq!(first.body["library"]["templates"], 4);
    assert_eq!(first.body["sample_client"], true);
    let again = c
        .post(
            "/api/onboarding/seed",
            json!({ "starter_library": true, "sample_client": true }),
        )
        .await;
    assert_eq!(
        again.body,
        json!({ "library": { "recipes": 0, "templates": 0 }, "sample_client": false })
    );
    let templates = c.get("/api/templates").await.body;
    assert_eq!(templates[0]["is_default"], 1);
    assert_eq!(templates[0]["recipes"].as_array().unwrap().len(), 3);

    let sample = c.get("/api/clients").await.body[0].clone();
    assert_eq!(sample["is_sample"], 1);
    assert_eq!(sample["allergens"], json!(["Tree Nuts"]));
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": sample["id"], "service_fee": 100 }),
        )
        .await;
    c.post(
        &format!("/api/invoices/from-session/{}", session.body["id"]),
        json!({}),
    )
    .await;
    let cleared = c.delete("/api/settings/clear-sample").await;
    assert_eq!(cleared.status, StatusCode::OK, "{}", cleared.body);
    assert_eq!(cleared.body["removed"], 1);
    assert_eq!(c.get("/api/clients").await.body, json!([]));
    assert_eq!(c.get("/api/invoices").await.body, json!([]));

    let done = c.post("/api/onboarding/complete", json!({})).await;
    assert_eq!(done.body, json!({ "success": true }));
    assert_eq!(
        c.get("/api/auth/me").await.body["onboarding_completed"],
        true
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn clients_crud_and_validation(pool: PgPool) {
    let c = chef(&pool, "Client Kitchen").await;
    for (body, msg) in [
        (json!({}), "Name is required"),
        (json!({ "name": 5 }), "Name is required"),
        (
            json!({ "name": "x".repeat(201) }),
            "Name must be 200 characters or fewer",
        ),
        (
            json!({ "name": "A", "email": "bad" }),
            "Invalid email format",
        ),
        (
            json!({ "name": "A", "phone": "12" }),
            "Invalid phone format",
        ),
        (
            json!({ "name": "A", "adults": -1 }),
            "adults must be between 0 and 1000",
        ),
        (
            json!({ "name": "A", "children": -2 }),
            "children must be between 0 and 1000",
        ),
        // Would wrap around to -1 in the INTEGER column.
        (
            json!({ "name": "A", "serving_size": 4_294_967_295_i64 }),
            "serving_size must be between 1 and 1000",
        ),
    ] {
        let r = c.post("/api/clients", body).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST);
        assert_eq!(r.body["error"], msg);
    }
    let created = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "allergens": ["Peanuts"], "oven_available": 0, "client_containers": 1 }),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED);
    let id = created.body["id"].as_i64().unwrap();
    assert_eq!(created.body["adults"], 2);
    assert_eq!(created.body["serving_size"], 4);
    assert_eq!(created.body["oven_available"], 0);
    assert_eq!(created.body["client_containers"], 1);
    assert_eq!(created.body["equipment"], json!([]));

    let put = c
        .put(
            &format!("/api/clients/{id}"),
            json!({ "adults": "3", "equipment": ["Wok"], "phone": null }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK, "{}", put.body);
    assert_eq!(put.body["adults"], 3);
    assert_eq!(put.body["equipment"], json!(["Wok"]));
    let empty = c.put(&format!("/api/clients/{id}"), json!({})).await;
    assert_eq!(empty.status, StatusCode::BAD_REQUEST);
    assert_eq!(empty.body["code"], "EMPTY_BODY");
    let bad_int = c
        .put(&format!("/api/clients/{id}"), json!({ "children": 1.5 }))
        .await;
    assert_eq!(bad_int.body["error"], "children must be an integer");
    let negative = c
        .put(&format!("/api/clients/{id}"), json!({ "adults": -1 }))
        .await;
    assert_eq!(negative.status, StatusCode::BAD_REQUEST);
    assert_eq!(negative.body["error"], "adults must be between 0 and 1000");
    let no_portions = c
        .put(&format!("/api/clients/{id}"), json!({ "serving_size": 0 }))
        .await;
    assert_eq!(no_portions.status, StatusCode::BAD_REQUEST);

    let list = c.get("/api/clients").await;
    assert_eq!(list.body[0]["session_count"], 0);
    assert_eq!(list.body[0]["last_session_date"], Value::Null);
    let detail = c.get(&format!("/api/clients/{id}")).await;
    assert_eq!(detail.body["sessions"], json!([]));

    assert_eq!(
        c.delete(&format!("/api/clients/{id}")).await.body,
        json!({ "success": true })
    );
    assert_eq!(
        c.get(&format!("/api/clients/{id}")).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        c.get("/api/clients/abc").await.status,
        StatusCode::NOT_FOUND
    );

    // Undo: restore brings the removed client back, with its data.
    let restored = c
        .post(&format!("/api/clients/{id}/restore"), json!({}))
        .await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.body);
    assert_eq!(restored.body, json!({ "success": true }));
    let back = c.get(&format!("/api/clients/{id}")).await;
    assert_eq!(back.status, StatusCode::OK);
    assert_eq!(back.body["adults"], 3);
    assert_eq!(c.get("/api/clients").await.body[0]["id"], id);
    // Restoring a client that isn't removed, or doesn't exist, is a 404.
    for uri in [
        format!("/api/clients/{id}/restore"),
        "/api/clients/999999/restore".to_string(),
        "/api/clients/abc/restore".to_string(),
    ] {
        assert_eq!(
            c.post(&uri, json!({})).await.status,
            StatusCode::NOT_FOUND,
            "{uri}"
        );
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn client_list_fields_must_be_lists_of_short_strings(pool: PgPool) {
    let c = chef(&pool, "List Kitchen").await;
    let long = "x".repeat(101);
    let too_many: Vec<String> = (0..51).map(|i| format!("item {i}")).collect();
    for (field, value) in [
        ("allergens", json!("Tree nuts")),
        ("dietary_styles", json!({ "vegan": true })),
        ("liked_proteins", json!([1, 2])),
        ("equipment", json!([long])),
        ("allergens", json!(too_many)),
    ] {
        let mut body = json!({ "name": "Jo" });
        body[field] = value.clone();
        let r = c.post("/api/clients", body).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{field} = {value}");
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
        assert_eq!(
            r.body["error"],
            format!("{field} must be a list of up to 50 short text items")
        );
    }

    let created = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "allergens": ["Dairy"], "dietary_styles": null }),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let id = created.body["id"].as_i64().unwrap();
    assert_eq!(created.body["dietary_styles"], json!([]));

    let bad = c
        .put(
            &format!("/api/clients/{id}"),
            json!({ "allergens": "Dairy" }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad.body["error"],
        "allergens must be a list of up to 50 short text items"
    );
    let unchanged = c.get(&format!("/api/clients/{id}")).await;
    assert_eq!(unchanged.body["allergens"], json!(["Dairy"]));
    let cleared = c
        .put(&format!("/api/clients/{id}"), json!({ "equipment": null }))
        .await;
    assert_eq!(cleared.status, StatusCode::OK, "{}", cleared.body);
    assert_eq!(cleared.body["equipment"], json!([]));

    // A bare string stored before this check existed still reads as a list.
    sqlx::query("UPDATE clients SET allergens = '\"Tree nuts\"'::jsonb, equipment = '{}'::jsonb WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    let legacy = c.get(&format!("/api/clients/{id}")).await;
    assert_eq!(legacy.body["allergens"], json!(["Tree nuts"]));
    assert_eq!(legacy.body["equipment"], json!([]));
    let listed = c.get("/api/clients").await;
    assert_eq!(listed.body[0]["allergens"], json!(["Tree nuts"]));
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn recipes_crud_filters_and_in_use_guard(pool: PgPool) {
    let c = chef(&pool, "Recipe Kitchen").await;
    let (_, recipe, _) = basics(&c).await;
    let detail = c.get(&format!("/api/recipes/{recipe}")).await;
    assert_eq!(detail.body["total_time"], 60);
    assert_eq!(detail.body["category"], "Other");
    assert_eq!(detail.body["session_fit"], "Session-Friendly");
    assert_eq!(detail.body["ingredients"].as_array().unwrap().len(), 2);

    // COALESCE semantics: absent fields keep their value; ingredients replace.
    let put = c
        .put(
            &format!("/api/recipes/{recipe}"),
            json!({ "chef_notes": "Day 2", "ingredients": [{ "name": "salt" }, { "name": " " }] }),
        )
        .await;
    assert_eq!(put.body["name"], "Stew");
    assert_eq!(put.body["chef_notes"], "Day 2");
    assert_eq!(put.body["ingredients"].as_array().unwrap().len(), 1);

    assert_eq!(
        c.get("/api/recipes?search=STE")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(c.get("/api/recipes?category=Couples").await.body, json!([]));

    let in_use = c.delete(&format!("/api/recipes/{recipe}")).await;
    assert_eq!(in_use.status, StatusCode::CONFLICT);
    assert_eq!(in_use.body["code"], "RECIPE_IN_USE");
    assert_eq!(in_use.body["session_count"], 1);

    let spare = c.post("/api/recipes", json!({ "name": "Salad" })).await;
    assert_eq!(
        spare.body.get("total_time"),
        None,
        "POST has no total_time, like Node"
    );
    let id = spare.body["id"].as_i64().unwrap();
    assert_eq!(
        c.delete(&format!("/api/recipes/{id}")).await.status,
        StatusCode::OK
    );
    assert_eq!(
        c.get("/api/recipes").await.body.as_array().unwrap().len(),
        1
    );
    assert_eq!(
        c.get("/api/recipes?active=false")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // Undo: restore brings the removed recipe back, ingredients and all.
    let restored = c
        .post(&format!("/api/recipes/{id}/restore"), json!({}))
        .await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.body);
    assert_eq!(restored.body, json!({ "success": true }));
    assert_eq!(
        c.get("/api/recipes").await.body.as_array().unwrap().len(),
        2
    );
    assert_eq!(
        c.get(&format!("/api/recipes/{id}")).await.body["name"],
        "Salad"
    );
    // Restoring a recipe that isn't removed, or doesn't exist, is a 404.
    for uri in [
        format!("/api/recipes/{id}/restore"),
        format!("/api/recipes/{recipe}/restore"),
        "/api/recipes/999999/restore".to_string(),
        "/api/recipes/abc/restore".to_string(),
    ] {
        assert_eq!(
            c.post(&uri, json!({})).await.status,
            StatusCode::NOT_FOUND,
            "{uri}"
        );
    }

    assert_eq!(
        c.post("/api/recipes", json!({})).await.status,
        StatusCode::BAD_REQUEST
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn templates_dedupe_own_recipes_and_reject_duplicates(pool: PgPool) {
    let c = chef(&pool, "Template Kitchen").await;
    let (_, recipe, _) = basics(&c).await;
    let t = c
        .post(
            "/api/templates",
            json!({ "name": " Weeknight ", "recipe_ids": [recipe, recipe.to_string(), 999_999, -1, "x"] }),
        )
        .await;
    assert_eq!(t.status, StatusCode::CREATED);
    assert_eq!(t.body["name"], "Weeknight");
    assert_eq!(t.body["recipe_ids"], json!([recipe]));
    assert_eq!(t.body["is_default"], 0);
    let dup = c
        .post("/api/templates", json!({ "name": "Weeknight" }))
        .await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.body["code"], "DUPLICATE_NAME");
    assert_eq!(
        c.post("/api/templates", json!({ "name": " " }))
            .await
            .status,
        StatusCode::BAD_REQUEST
    );

    let id = t.body["id"].as_i64().unwrap();
    let put = c
        .put(
            &format!("/api/templates/{id}"),
            json!({ "name": "Weekend", "recipe_ids": [] }),
        )
        .await;
    assert_eq!(put.body["recipes"], json!([]));
    let from = c
        .post(&format!("/api/sessions/from-template/{id}"), json!({}))
        .await;
    assert_eq!(
        from.body,
        json!({ "recipe_ids": [], "template_name": "Weekend" })
    );
    assert_eq!(
        c.delete(&format!("/api/templates/{id}")).await.status,
        StatusCode::OK
    );
    assert_eq!(
        c.delete(&format!("/api/templates/{id}")).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn template_with_a_deleted_recipe_still_starts_a_session(pool: PgPool) {
    let c = chef(&pool, "Template Delete Kitchen").await;
    let (client, kept, _) = basics(&c).await;
    let gone = c
        .post("/api/recipes", json!({ "name": "Retired Soup" }))
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let t = c
        .post(
            "/api/templates",
            json!({ "name": "Usual", "recipe_ids": [gone, kept] }),
        )
        .await;
    assert_eq!(t.status, StatusCode::CREATED);
    let template = t.body["id"].as_i64().unwrap();
    assert_eq!(
        c.delete(&format!("/api/recipes/{gone}")).await.status,
        StatusCode::OK
    );

    let from = c
        .post(
            &format!("/api/sessions/from-template/{template}"),
            json!({}),
        )
        .await;
    assert_eq!(from.status, StatusCode::OK);
    assert_eq!(from.body["recipe_ids"], json!([kept]));
    // What the New Session page does with the answer.
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "recipe_ids": from.body["recipe_ids"] }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn grocery_list_keeps_every_amount_when_merging(pool: PgPool) {
    let c = chef(&pool, "Grocery Merge Kitchen").await;
    let client = c.post("/api/clients", json!({ "name": "Sam" })).await.body["id"].clone();
    let recipe = |name: &str, ingredients: Value| {
        let c = &c;
        let name = name.to_string();
        async move {
            let r = c
                .post(
                    "/api/recipes",
                    json!({ "name": name, "servings_base": 4, "ingredients": ingredients }),
                )
                .await;
            assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
            r.body["id"].clone()
        }
    };
    let a = recipe(
        "Soup",
        json!([{ "name": "salt" }, { "name": "limes" }, { "name": "sugar", "qty_4_serving": "½ cup" },
               { "name": "eggs", "qty_4_serving": "2" }]),
    )
    .await;
    let b = recipe(
        "Stew",
        json!([{ "name": "salt", "qty_4_serving": "to taste" }, { "name": "limes", "qty_4_serving": "2" },
               { "name": "sugar", "qty_4_serving": "1 cup" },
               { "name": "eggs", "qty_4_serving": "a few" }]),
    )
    .await;
    let d = recipe(
        "Bake",
        json!([{ "name": "limes", "qty_4_serving": "1" }, { "name": "eggs", "qty_4_serving": "1" }]),
    )
    .await;
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "serving_size": 4, "recipe_ids": [a, b, d] }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
    let id = session.body["id"].as_i64().unwrap();
    let list = c.get(&format!("/api/sessions/{id}/grocery")).await;
    assert_eq!(list.status, StatusCode::OK);
    let total = |name: &str| {
        list.body["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["ingredient_name"] == name)
            .map(|i| i["total_quantity"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    // Soup gave no amount; the other dishes' amounts still count.
    assert_eq!(total("salt"), vec!["to taste"]);
    assert_eq!(total("limes"), vec!["3"]);
    // "½ cup" is half a cup, and sums with Stew's cup.
    assert_eq!(total("sugar"), vec!["1 1/2 cups"]);
    // "a few" can't be summed: nothing is dropped.
    assert_eq!(total("eggs"), vec!["2 + a few + 1"]);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn sessions_lifecycle(pool: PgPool) {
    let c = chef(&pool, "Session Kitchen").await;
    let (client, recipe, session) = basics(&c).await;
    let d = c.get(&format!("/api/sessions/{session}")).await.body;
    assert_eq!(d["client_name"], "Jo");
    assert_eq!(d["client_allergens"], json!([]));
    assert_eq!(d["gross_margin"], 150.0);
    assert_eq!(d["margin_pct"], 75.0);
    assert_eq!(d["dishes"][0]["total_time"], 60);
    assert_eq!(d["dishes"][0]["sort_order"], 0);

    let list = c
        .get(&format!("/api/sessions?client_id={client}"))
        .await
        .body;
    assert_eq!(list[0]["dish_count"], 1);
    assert_eq!(
        list[0]["client_allergens"], "[]",
        "the list route returns raw JSON text"
    );
    let upcoming = c
        .get("/api/sessions?upcoming=true&today=2026-11-04")
        .await
        .body;
    assert_eq!(upcoming, json!([]));
    assert_eq!(
        c.get("/api/sessions?status=Nope").await.status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        c.post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "soon" })
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    let put = c
        .put(
            &format!("/api/sessions/{session}"),
            json!({ "status": "Confirmed", "recipe_ids": [recipe, recipe] }),
        )
        .await;
    assert_eq!(put.body["status"], "Confirmed");
    assert_eq!(put.body["dishes"].as_array().unwrap().len(), 2);
    let bad = c
        .put(
            &format!("/api/sessions/{session}"),
            json!({ "recipe_ids": [999_999] }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);

    let clone = c
        .post(
            &format!("/api/sessions/{session}/clone"),
            json!({ "days_offset": "-3" }),
        )
        .await;
    assert_eq!(clone.status, StatusCode::CREATED);
    assert_eq!(clone.body["session_date"], "2026-10-31");
    assert_eq!(clone.body["status"], "Pending");
    let cid = clone.body["id"].as_i64().unwrap();
    assert_eq!(
        c.post(
            &format!("/api/sessions/{session}/clone"),
            json!({ "days_offset": 400 })
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    let done = c
        .post(&format!("/api/sessions/{cid}/complete"), json!({}))
        .await;
    assert_eq!(done.body["status"], "Completed");
    assert!(done.body["completed_at"].is_string());
    let again = c
        .post(&format!("/api/sessions/{cid}/complete"), json!({}))
        .await;
    assert_eq!(again.status, StatusCode::CONFLICT);
    assert_eq!(again.body["code"], "ALREADY_COMPLETED");

    let dishes = c
        .post(
            &format!("/api/sessions/{cid}/dishes"),
            json!({ "recipe_ids": [] }),
        )
        .await;
    assert_eq!(dishes.body["dishes"], json!([]));

    // An attached invoice blocks deletion until it's voided.
    let inv = c
        .post(&format!("/api/invoices/from-session/{session}"), json!({}))
        .await;
    let blocked = c.delete(&format!("/api/sessions/{session}")).await;
    assert_eq!(blocked.status, StatusCode::CONFLICT);
    assert_eq!(blocked.body["invoice_id"], inv.body["id"]);
    c.put(
        &format!("/api/invoices/{}", inv.body["id"]),
        json!({ "status": "void" }),
    )
    .await;
    // A payment event on the void invoice (a failed card, say).
    let inv_id = inv.body["id"].as_i64().unwrap();
    sqlx::query(
        "INSERT INTO payment_events (account_id, invoice_id, event_type) VALUES ($1, $2, 'payment_intent.payment_failed')",
    )
    .bind(c.id)
    .bind(inv_id)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        c.delete(&format!("/api/sessions/{session}")).await.status,
        StatusCode::OK
    );
    assert_eq!(
        c.get(&format!("/api/sessions/{session}")).await.status,
        StatusCode::NOT_FOUND
    );
    // The void invoice stays as a record, unlinked from the deleted session,
    // and keeps its payment events.
    let kept = c.get(&format!("/api/invoices/{inv_id}")).await;
    assert_eq!(kept.status, StatusCode::OK, "{}", kept.body);
    assert_eq!(kept.body["status"], "void");
    assert_eq!(kept.body["session_id"], Value::Null);
    let events: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM payment_events WHERE invoice_id = $1")
            .bind(inv_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(events, 1);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn repeating_sessions_book_the_next_one_on_completion(pool: PgPool) {
    let c = chef(&pool, "Weekly Kitchen").await;
    let (client, _, session) = basics(&c).await;

    // Validation on create and update.
    let bad = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "2026-11-03", "repeat_every_weeks": 9 }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    // Fractions and junk are rejected, not rounded or read as "off".
    for junk in [json!(2.5), json!("invalid"), json!({}), json!(-1)] {
        let res = c
            .put(
                &format!("/api/sessions/{session}"),
                json!({ "repeat_every_weeks": junk }),
            )
            .await;
        assert_eq!(res.status, StatusCode::BAD_REQUEST, "{junk}");
    }
    let set = c
        .put(
            &format!("/api/sessions/{session}"),
            json!({ "repeat_every_weeks": 2, "session_time": "09:30" }),
        )
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    assert_eq!(set.body["repeat_every_weeks"], 2);

    // Completing books the next session two weeks later, with the menu.
    let done = c
        .post(&format!("/api/sessions/{session}/complete"), json!({}))
        .await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["status"], "Completed");
    assert_eq!(done.body["next_session_date"], "2026-11-17");
    let next_id = done.body["next_session_id"].as_i64().unwrap();
    let next = c.get(&format!("/api/sessions/{next_id}")).await.body;
    assert_eq!(next["status"], "Pending");
    assert_eq!(next["session_time"], "09:30");
    assert_eq!(next["service_fee"], 200.0);
    assert_eq!(next["repeat_every_weeks"], 2);
    assert_eq!(next["repeat_of"], session);
    assert_eq!(next["dishes"].as_array().unwrap().len(), 1);
    assert!(next["completed_at"].is_null());

    // Re-completing (after a status reset) never books a second follow-up.
    c.put(
        &format!("/api/sessions/{session}"),
        json!({ "status": "Pending" }),
    )
    .await;
    let again = c
        .post(&format!("/api/sessions/{session}/complete"), json!({}))
        .await;
    assert_eq!(again.body["next_session_id"], next_id);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE repeat_of = $1")
        .bind(session)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 1);

    // The chain continues from the follow-up.
    let third = c
        .post(&format!("/api/sessions/{next_id}/complete"), json!({}))
        .await;
    assert_eq!(third.body["next_session_date"], "2026-12-01");

    // One-off sessions and inactive clients book nothing.
    let one_off = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "2026-11-04" }),
        )
        .await;
    let done = c
        .post(
            &format!("/api/sessions/{}/complete", one_off.body["id"]),
            json!({}),
        )
        .await;
    assert!(done.body["next_session_id"].is_null());
    let weekly = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "2026-11-05", "repeat_every_weeks": 1 }),
        )
        .await;
    assert_eq!(weekly.body["repeat_every_weeks"], 1);
    sqlx::query("UPDATE clients SET is_active = false WHERE id = $1")
        .bind(client)
        .execute(&pool)
        .await
        .unwrap();
    let done = c
        .post(
            &format!("/api/sessions/{}/complete", weekly.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(done.status, StatusCode::OK);
    assert!(done.body["next_session_id"].is_null());

    // Clearing the repeat.
    let cleared = c
        .put(
            &format!("/api/sessions/{}", weekly.body["id"]),
            json!({ "repeat_every_weeks": null }),
        )
        .await;
    assert!(cleared.body["repeat_every_weeks"].is_null());
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn grocery_generates_merges_and_toggles(pool: PgPool) {
    let c = chef(&pool, "Grocery Kitchen").await;
    let (_, recipe, session) = basics(&c).await;
    let other = c
        .post(
            "/api/recipes",
            json!({ "name": "Soup", "ingredients": [
                { "name": "Onion ", "qty_4_serving": "1/2 cups" },
                { "name": "Stock", "qty_4_serving": "1 Cup" },
                { "name": "Butter", "qty_4_serving": "1.5 Tablespoons" }] }),
        )
        .await;
    c.put(
        &format!("/api/sessions/{session}"),
        json!({ "recipe_ids": [recipe, other.body["id"]] }),
    )
    .await;

    let generated = c
        .get(&format!("/api/sessions/{session}/grocery"))
        .await
        .body;
    assert_eq!(generated["generated"], true);
    assert_eq!(generated["session_id"], session.to_string());
    let onion = generated["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["ingredient_name"] == "onion")
        .unwrap()
        .clone();
    assert_eq!(onion["total_quantity"], "2 cups");
    assert_eq!(
        onion["source_dishes"],
        json!(["Stew: 1 1/2 cups", "Soup: 1/2 cups"])
    );
    let find = |name: &str| {
        generated["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| {
                i["ingredient_name"]
                    .as_str()
                    .unwrap()
                    .eq_ignore_ascii_case(name)
            })
            .cloned()
            .collect::<Vec<_>>()
    };
    // "2 cups" + "1 Cup" is one line, not two.
    let stock = find("stock");
    assert_eq!(stock.len(), 1, "{stock:?}");
    assert_eq!(stock[0]["total_quantity"], "3 cups");
    // A one-dish amount is printed like a summed one: "1.5 Tablespoons" → "1 1/2 tbsp".
    assert_eq!(find("butter")[0]["total_quantity"], "1 1/2 tbsp");
    // Sorted by store section: Produce ("Other" for missing) ... Canned before Other
    assert_eq!(generated["items"][0]["store_section"], "Canned & Jarred");

    let stored = c
        .post(
            &format!("/api/sessions/{session}/grocery/generate"),
            json!({}),
        )
        .await
        .body;
    assert!(stored.get("generated").is_none());
    let item = stored["items"][0]["id"].as_i64().unwrap();
    assert_eq!(stored["items"][0]["is_checked"], 0);
    let t1 = c.put(&format!("/api/grocery/{item}"), json!({})).await;
    assert_eq!(t1.body["is_checked"], 1);
    let t2 = c
        .put(&format!("/api/grocery/{item}"), json!({ "is_checked": 1 }))
        .await;
    assert_eq!(t2.body["is_checked"], 1);
    assert_eq!(
        c.put("/api/grocery/999999", json!({})).await.status,
        StatusCode::NOT_FOUND
    );
}

/// DEFECTS P1-2: a session can serve any household size, and the grocery
/// list scales each recipe from its own base servings (it used to pick a fixed
/// 4- or 6-serving column: a 6-serving chili came out at 1.5× for 6).
#[sqlx::test(migrator = "MIGRATOR")]
async fn grocery_scales_every_recipe_to_any_household_size(pool: PgPool) {
    let c = chef(&pool, "Scaling Kitchen").await;
    let client = c
        .post("/api/clients", json!({ "name": "Okafor Household" }))
        .await
        .body["id"]
        .clone();
    let bowl = c
        .post(
            "/api/recipes",
            json!({ "name": "Rice Bowl", "servings_base": 4, "ingredients": [
                { "name": "Rice", "qty_4_serving": "2 cups" },
                { "name": "Olive oil", "qty_4_serving": "1 tbsp" },
                { "name": "Garlic", "qty_4_serving": "2-3 cloves" },
                { "name": "Parsley", "qty_4_serving": "some" },
                { "name": "Salt", "qty_4_serving": "to taste" }] }),
        )
        .await
        .body["id"]
        .clone();
    let chili = c
        .post(
            "/api/recipes",
            json!({ "name": "Chili", "servings_base": 6, "ingredients": [
                { "name": "Black beans", "qty_4_serving": "3 can" },
                { "name": "Rice", "qty_4_serving": "1 1/2 cups" }] }),
        )
        .await
        .body["id"]
        .clone();

    // servings → (rice: 2 cups/4 + 1 1/2 cups/6, oil: 1 tbsp/4, beans: 3 cans/6,
    // garlic: 2-3 cloves/4)
    let cases = [
        (
            1,
            "3/4 cup",
            "1/4 tbsp",
            "1/2 can",
            "Rice Bowl: 1/2 cup",
            "1/2-3/4 clove",
        ),
        (
            2,
            "1 1/2 cups",
            "1/2 tbsp",
            "1 can",
            "Rice Bowl: 1 cup",
            "1-1 1/2 cloves",
        ),
        (
            3,
            "2 1/4 cups",
            "3/4 tbsp",
            "1 1/2 cans",
            "Rice Bowl: 1 1/2 cups",
            "1 1/2-2 1/4 cloves",
        ),
        (
            5,
            "3 3/4 cups",
            "1 1/4 tbsp",
            "2 1/2 cans",
            "Rice Bowl: 2 1/2 cups",
            "2 1/2-3 3/4 cloves",
        ),
        // At each recipe's own size nothing changes (the 6-serving chili
        // used to come out at 4 1/2 cans here).
        (
            6,
            "4 1/2 cups",
            "1 1/2 tbsp",
            "3 cans",
            "Rice Bowl: 3 cups",
            "3-4 1/2 cloves",
        ),
    ];
    for (servings, rice, oil, beans, rice_source, garlic) in cases {
        let session = c
            .post(
                "/api/sessions",
                json!({ "client_id": client, "session_date": "2026-12-01",
                        "serving_size": servings, "recipe_ids": [bowl, chili] }),
            )
            .await;
        assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
        assert_eq!(session.body["serving_size"], servings);
        let id = session.body["id"].as_i64().unwrap();
        for list in [
            c.get(&format!("/api/sessions/{id}/grocery")).await.body,
            c.post(&format!("/api/sessions/{id}/grocery/generate"), json!({}))
                .await
                .body,
        ] {
            let item = |name: &str| {
                list["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|i| i["ingredient_name"] == name)
                    .unwrap_or_else(|| panic!("{name} missing for {servings}: {list}"))
                    .clone()
            };
            assert_eq!(item("Rice")["total_quantity"], rice, "rice for {servings}");
            assert_eq!(
                item("Olive oil")["total_quantity"],
                oil,
                "oil for {servings}"
            );
            assert_eq!(
                item("Black beans")["total_quantity"],
                beans,
                "beans for {servings}"
            );
            assert_eq!(item("Rice")["source_dishes"][0], rice_source);
            assert_eq!(item("Salt")["total_quantity"], "to taste");
            assert_eq!(
                item("Garlic")["total_quantity"],
                garlic,
                "garlic for {servings}"
            );
            // An amount that isn't a number can't be scaled; it says which
            // size it was written for.
            assert_eq!(item("Parsley")["total_quantity"], "some (as written for 4)");
        }
    }

    // At the recipe's base size, amounts read as the recipe wrote them.
    let four = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "session_date": "2026-12-01",
                    "serving_size": 4, "recipe_ids": [bowl] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let list = c.get(&format!("/api/sessions/{four}/grocery")).await.body;
    let item = |name: &str| {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["ingredient_name"] == name)
            .unwrap()
            .clone()
    };
    assert_eq!(item("Garlic")["total_quantity"], "2-3 cloves");
    assert_eq!(item("Garlic")["source_dishes"][0], "Rice Bowl: 2-3 cloves");
    assert_eq!(item("Parsley")["total_quantity"], "some");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn session_servings_must_be_a_whole_number_from_1_to_50(pool: PgPool) {
    let c = chef(&pool, "Servings Kitchen").await;
    let (client, _, session) = basics(&c).await;
    for bad in [json!(0), json!(-1), json!(51), json!("lots")] {
        let created = c
            .post(
                "/api/sessions",
                json!({ "client_id": client, "serving_size": bad }),
            )
            .await;
        assert_eq!(
            created.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            created.body
        );
        let updated = c
            .put(
                &format!("/api/sessions/{session}"),
                json!({ "serving_size": bad }),
            )
            .await;
        assert_eq!(
            updated.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            updated.body
        );
    }
    for good in [1, 2, 3, 5, 7, 50] {
        let updated = c
            .put(
                &format!("/api/sessions/{session}"),
                json!({ "serving_size": good }),
            )
            .await;
        assert_eq!(updated.status, StatusCode::OK, "{good}: {}", updated.body);
        assert_eq!(updated.body["serving_size"], good);
    }
    // Leaving it out still means the default.
    let plain = c
        .post("/api/sessions", json!({ "client_id": client }))
        .await;
    assert_eq!(plain.body["serving_size"], 4);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn planner_scales_and_groups(pool: PgPool) {
    let c = chef(&pool, "Planner Kitchen").await;
    let (_, recipe, _) = basics(&c).await;
    let res = c
        .post(
            "/api/planner/ingredients",
            json!({ "recipe_ids": [recipe], "serving_size": 6 }),
        )
        .await
        .body;
    assert_eq!(res["recipe_count"], 1);
    assert_eq!(res["recipe_names"], json!(["Stew"]));
    assert_eq!(res["total_items"], 2);
    let sections: Vec<&str> = res["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["section"].as_str().unwrap())
        .collect();
    assert_eq!(sections, ["Canned & Jarred", "Other"]);
    // 1 1/2 cups for 4 → 2 1/4 cups for 6
    assert_eq!(res["sections"][1]["items"][0]["quantity"], "2 1/4 cups");
    assert_eq!(res["sections"][1]["items"][0]["amount"], 2.25);
    let empty = c.post("/api/planner/ingredients", json!({})).await.body;
    assert_eq!(
        empty,
        json!({ "sections": [], "total_items": 0, "recipe_count": 0 })
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn planner_adds_up_and_scales_ranges(pool: PgPool) {
    let c = chef(&pool, "Range Kitchen").await;
    let mut ids = Vec::new();
    for (name, garlic) in [("Soup", "2-3 cloves"), ("Stir Fry", "2-3 cloves")] {
        let r = c
            .post(
                "/api/recipes",
                json!({
                    "name": name,
                    "servings_base": 4,
                    "ingredients": [{ "name": "Garlic", "qty_4_serving": garlic, "store_section": "Produce" }],
                }),
            )
            .await;
        assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
        ids.push(r.body["id"].as_i64().unwrap());
    }
    let item = |res: &serde_json::Value| res["sections"][0]["items"][0].clone();

    // The same range from two recipes is added up, not shown once.
    let res = c
        .post(
            "/api/planner/ingredients",
            json!({ "recipe_ids": ids, "serving_size": 4 }),
        )
        .await
        .body;
    assert_eq!(res["total_items"], 1, "{res}");
    assert_eq!(item(&res)["quantity"], "4-6 cloves");
    assert_eq!(item(&res)["amount"], serde_json::Value::Null);
    assert_eq!(item(&res)["multi_source"], true);

    // A range scales at both ends with the serving size.
    let res = c
        .post(
            "/api/planner/ingredients",
            json!({ "recipe_ids": [ids[0]], "serving_size": 8 }),
        )
        .await
        .body;
    assert_eq!(item(&res)["quantity"], "4-6 cloves");
    let res = c
        .post(
            "/api/planner/ingredients",
            json!({ "recipe_ids": [ids[0]], "serving_size": 2 }),
        )
        .await
        .body;
    assert_eq!(item(&res)["quantity"], "1-1 1/2 cloves");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn costs_summary_and_csv(pool: PgPool) {
    let c = chef(&pool, "Cost Kitchen").await;
    let client = c
        .post("/api/clients", json!({ "name": "=HYPERLINK(\"x\")" }))
        .await;
    let today = chrono::Utc::now().date_naive().to_string();
    c.post(
        "/api/sessions",
        json!({ "client_id": client.body["id"], "session_date": today,
                "service_fee": 200, "ingredient_cost": 50.5 }),
    )
    .await;
    let s = c.get("/api/costs/summary").await.body;
    assert_eq!(s["total_revenue"], 200.0);
    assert_eq!(s["gross_margin"], 149.5);
    assert_eq!(s["margin_pct"], 74.8);
    assert_eq!(s["session_count"], 1);
    assert_eq!(s["ytd_sessions"], 1);
    assert_eq!(s["overdue_count"], 0);

    let sessions = c.get("/api/costs/sessions?days=7").await.body;
    assert_eq!(sessions[0]["margin_pct"], 74.8);
    assert_eq!(sessions[0]["invoice_id"], Value::Null);
    let by_client = c.get("/api/costs/by-client").await.body;
    assert_eq!(by_client[0]["avg_fee"], 200.0);

    let csv = c.get("/api/costs/export-csv").await;
    assert_eq!(csv.status, StatusCode::OK);
    assert!(
        csv.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/csv")
    );
    assert_eq!(
        csv.text,
        format!(
            "Date,Client,Service Fee,Ingredient Cost,Gross Margin,Margin %,Status\n\"{today}\",\"'=HYPERLINK(\"\"x\"\")\",\"200\",\"50.5\",\"149.5\",\"74.8%\",\"Pending\""
        )
    );
    // SEC8: 10 exports per 15 minutes per account
    for _ in 0..9 {
        assert_eq!(c.get("/api/costs/export-csv").await.status, StatusCode::OK);
    }
    let limited = c.get("/api/costs/export-csv").await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.body["code"], "RATE_LIMITED");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn costs_keep_negative_margins_numeric_and_show_invoice_due_dates(pool: PgPool) {
    let c = chef(&pool, "Loss Kitchen").await;
    let client = c.post("/api/clients", json!({ "name": "Al" })).await;
    let today = chrono::Utc::now().date_naive().to_string();
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": today,
                    "service_fee": 100, "ingredient_cost": 120 }),
        )
        .await;
    // R7: a loss stays a number in the CSV, not the text "'-20".
    let csv = c.get("/api/costs/export-csv").await.text;
    assert!(
        csv.ends_with(r#""100","120","-20","-20%","Pending""#),
        "{csv}"
    );

    // R6: the costs table gets the invoice's due date for its overdue ring.
    let inv = c
        .post(
            &format!("/api/invoices/from-session/{}", session.body["id"]),
            json!({}),
        )
        .await;
    let rows = c.get("/api/costs/sessions?days=7").await.body;
    assert_eq!(rows[0]["invoice_id"], inv.body["id"]);
    assert_eq!(rows[0]["invoice_due_date"], inv.body["due_date"]);
    assert!(rows[0]["invoice_due_date"].is_string());
}

/// Today's date at a fixed UTC offset (zones without DST only).
fn today_at(offset_hours: i64) -> chrono::NaiveDate {
    (chrono::Utc::now() + chrono::Duration::hours(offset_hours)).date_naive()
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn today_month_and_overdue_follow_the_account_time_zone(pool: PgPool) {
    // UTC+14: its date is ahead of UTC's for most of every day.
    let c = chef(&pool, "Island Kitchen").await;
    let set = c
        .put("/api/settings", json!({ "timezone": "Pacific/Kiritimati" }))
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    let today = today_at(14);
    let yesterday = today - chrono::Duration::days(1);
    let client = c.post("/api/clients", json!({ "name": "Kai" })).await;
    let cid = client.body["id"].as_i64().unwrap();

    // New invoices are issued on the local date.
    let inv = c
        .post(&format!("/api/invoices/from-client/{cid}"), json!({}))
        .await;
    assert_eq!(inv.body["issue_date"], today.to_string());
    assert_eq!(
        inv.body["due_date"],
        (today + chrono::Duration::days(14)).to_string()
    );

    // Overdue: due yesterday (local) counts, due today doesn't.
    for (due, status) in [(yesterday, "sent"), (today, "sent")] {
        c.post(
            "/api/invoices",
            json!({ "client_id": cid, "status": status, "due_date": due.to_string(),
                    "line_items": [{ "quantity": 1, "unit_price": 10 }] }),
        )
        .await;
    }
    let s = c.get("/api/costs/summary").await.body;
    assert_eq!(s["overdue_count"], 1, "{s}");

    // "Upcoming" without the client's date uses the local date too.
    for date in [yesterday, today] {
        c.post(
            "/api/sessions",
            json!({ "client_id": cid, "session_date": date.to_string(), "service_fee": 100 }),
        )
        .await;
    }
    let upcoming = c.get("/api/sessions?upcoming=true").await.body;
    let dates: Vec<&str> = upcoming
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["session_date"].as_str().unwrap())
        .collect();
    assert_eq!(dates, vec![today.to_string()]);

    // UTC-12: a session dated "today" there is this month's revenue locally,
    // and an invoice due today isn't overdue yet.
    let west = chef(&pool, "Far West Kitchen").await;
    west.put("/api/settings", json!({ "timezone": "Etc/GMT+12" }))
        .await;
    let w_today = today_at(-12);
    let wc = west.post("/api/clients", json!({ "name": "Wes" })).await;
    let wid = wc.body["id"].as_i64().unwrap();
    west.post(
        "/api/sessions",
        json!({ "client_id": wid, "session_date": w_today.to_string(), "service_fee": 80 }),
    )
    .await;
    west.post(
        "/api/invoices",
        json!({ "client_id": wid, "status": "sent", "due_date": w_today.to_string() }),
    )
    .await;
    let ws = west.get("/api/costs/summary").await.body;
    assert_eq!(ws["total_revenue"], 80.0, "{ws}");
    assert_eq!(ws["overdue_count"], 0, "{ws}");

    // No time zone set: UTC, as before.
    let plain = chef(&pool, "Plain Kitchen").await;
    let pc = plain.post("/api/clients", json!({ "name": "Pat" })).await;
    let pinv = plain
        .post(
            &format!("/api/invoices/from-client/{}", pc.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(pinv.body["issue_date"], today_at(0).to_string());
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn invoices_numbering_totals_and_status_rules(pool: PgPool) {
    let c = chef(&pool, "Invoice Kitchen").await;
    let (client, _, session) = basics(&c).await;
    c.put(
        "/api/settings",
        json!({ "invoice_prefix": "ik", "default_service_fee": 120 }),
    )
    .await;
    let year = chrono::Utc::now().format("%Y");

    let from_session = c
        .post(&format!("/api/invoices/from-session/{session}"), json!({}))
        .await
        .body;
    assert_eq!(from_session["invoice_number"], format!("IK-{year}-0001"));
    assert_eq!(from_session["total"], 250.0);
    assert_eq!(from_session["recipes_summary"], json!(["Stew"]));
    assert_eq!(from_session["container_count"], 4);
    assert_eq!(from_session["line_items"].as_array().unwrap().len(), 2);
    assert_eq!(from_session["client_name_ref"], "Jo");

    let from_client = c
        .post(&format!("/api/invoices/from-client/{client}"), json!({}))
        .await
        .body;
    assert_eq!(from_client["invoice_number"], format!("IK-{year}-0002"));
    assert_eq!(from_client["service_fee"], 120.0);
    assert_eq!(from_client["line_items"][0]["description"], "Chef Service");

    let blank = c
        .post(
            "/api/invoices",
            json!({ "tax_rate": 8.25, "line_items": [
                { "description": "A", "quantity": 1, "unit_price": 100.10, "amount": 100.10 },
                { "description": "B", "quantity": "2", "unit_price": "10.025", "amount": 20.05 } ] }),
        )
        .await;
    assert_eq!(blank.status, StatusCode::CREATED, "{}", blank.body);
    assert_eq!(blank.body["subtotal"], 120.15);
    assert_eq!(blank.body["tax_amount"], 9.91);
    assert_eq!(blank.body["total"], 130.06);
    // An item without `amount` is worth qty × price, in the stored line and
    // in the totals alike (R5).
    let partial = c
        .post(
            "/api/invoices",
            json!({ "line_items": [{ "quantity": 2, "unit_price": 5 }, { "quantity": 1, "unit_price": 1, "amount": 1 }] }),
        )
        .await
        .body;
    assert_eq!(partial["line_items"][0]["amount"], 10.0);
    assert_eq!(partial["subtotal"], 11.0);
    assert_eq!(partial["total"], 11.0);
    c.delete(&format!("/api/invoices/{}", partial["id"])).await;
    let id = blank.body["id"].as_i64().unwrap();

    let bad = c
        .post(
            "/api/invoices",
            json!({ "line_items": [{ "quantity": "x", "unit_price": 1 }] }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    // Unknown statuses would drop out of every total (R8).
    let odd = c.post("/api/invoices", json!({ "status": "PAID" })).await;
    assert_eq!(odd.status, StatusCode::BAD_REQUEST);
    let odd = c
        .put(&format!("/api/invoices/{id}"), json!({ "status": "x" }))
        .await;
    assert_eq!(odd.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        c.get("/api/invoices").await.body.as_array().unwrap().len(),
        3
    );

    let paid = c
        .put(&format!("/api/invoices/{id}"), json!({ "status": "paid" }))
        .await;
    assert!(paid.body["paid_at"].is_string());
    let locked = c
        .put(&format!("/api/invoices/{id}"), json!({ "status": "draft" }))
        .await;
    assert_eq!(locked.status, StatusCode::CONFLICT);
    assert_eq!(locked.body["code"], "STATUS_LOCKED");
    let keep = c.delete(&format!("/api/invoices/{id}")).await;
    assert_eq!(keep.status, StatusCode::CONFLICT);

    let void_id = from_client["id"].as_i64().unwrap();
    c.put(
        &format!("/api/invoices/{void_id}"),
        json!({ "status": "void" }),
    )
    .await;
    let soft = c.delete(&format!("/api/invoices/{void_id}")).await;
    assert_eq!(soft.body, json!({ "success": true, "soft_deleted": true }));
    assert_eq!(
        c.get("/api/invoices").await.body.as_array().unwrap().len(),
        2
    );

    // Numbers never repeat after a delete
    let next = c.post("/api/invoices", json!({})).await.body;
    assert_eq!(next["invoice_number"], format!("IK-{year}-0004"));

    let unknown_client = c
        .post("/api/invoices", json!({ "client_id": 999_999 }))
        .await;
    assert_eq!(unknown_client.status, StatusCode::BAD_REQUEST);
    assert_eq!(unknown_client.body["error"], "Client not found");
}

/// The dashboard's month-to-date trend compares with the same days of last
/// month: the 1st up to today's day number (or last month's end), not the
/// whole month, in the account's time zone.
#[sqlx::test(migrator = "MIGRATOR")]
async fn collected_prev_mtd_covers_the_same_days_of_last_month(pool: PgPool) {
    use chrono::{Datelike, Months, NaiveDate};
    let c = chef(&pool, "Trend Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Tess" })).await.body["id"]
        .as_i64()
        .unwrap();
    let today = today_at(0);
    let this_month = today.with_day(1).unwrap();
    let prev_start = this_month - Months::new(1);
    // `checked_sub_months` clamps (Mar 31 → Feb 28/29), like the server.
    let prev_same_day = today.checked_sub_months(Months::new(1)).unwrap();

    // A paid invoice of `amount` with paid_at at noon UTC on `day`.
    let paid = |day: NaiveDate, amount: i64| {
        let (c, pool) = (&c, &pool);
        async move {
            let inv = c
                .post(
                    "/api/invoices",
                    json!({ "client_id": cid, "status": "sent",
                            "line_items": [{ "quantity": 1, "unit_price": amount }] }),
                )
                .await;
            sqlx::query(
                "UPDATE invoices SET status = 'paid', paid_at = ($2::date + time '12:00') AT TIME ZONE 'UTC'
                  WHERE id = $1",
            )
            .bind(inv.body["id"].as_i64().unwrap())
            .bind(day)
            .execute(pool)
            .await
            .unwrap();
        }
    };
    paid(prev_start, 100).await; // counts
    if prev_same_day != prev_start {
        paid(prev_same_day, 20).await; // counts (the same day number)
    }
    let after = prev_same_day + chrono::Duration::days(1);
    if after < this_month {
        paid(after, 1000).await; // later in last month: doesn't count
    }
    paid(prev_start - chrono::Duration::days(1), 5000).await; // two months ago
    paid(today, 7).await; // this month: collected_mtd, not the comparison

    let s = c.get("/api/costs/summary").await.body;
    let expected = if prev_same_day != prev_start {
        120.0
    } else {
        100.0
    };
    assert_eq!(s["collected_prev_mtd"], expected, "{s}");
    assert_eq!(s["collected_mtd"], 7.0, "{s}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn paid_and_void_invoices_are_locked(pool: PgPool) {
    let c = chef(&pool, "Ledger Kitchen").await;
    let (_, _, session) = basics(&c).await;
    let inv = c
        .post(&format!("/api/invoices/from-session/{session}"), json!({}))
        .await;
    assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
    let id = inv.body["id"].as_i64().unwrap();
    let uri = format!("/api/invoices/{id}");
    let mut full = inv.body.clone();
    full["status"] = json!("paid");
    let paid = c.put(&uri, full.clone()).await;
    assert_eq!(paid.status, StatusCode::OK, "{}", paid.body);
    let total = paid.body["total"].clone();

    // Repricing a paid invoice is refused...
    let mut repriced = paid.body.clone();
    repriced["line_items"] = json!([{ "description": "Changed", "quantity": 1, "unit_price": 1 }]);
    let refused = c.put(&uri, repriced).await;
    assert_eq!(refused.status, StatusCode::CONFLICT);
    assert_eq!(refused.body["code"], "STATUS_LOCKED");
    // ...a partial body can't wipe it, and only the internal notes change.
    let mut noted = paid.body.clone();
    noted["internal_notes"] = json!("paid by check #12");
    noted["client_name"] = json!("Someone Else");
    let saved = c.put(&uri, noted).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert_eq!(saved.body["internal_notes"], "paid by check #12");
    assert_eq!(saved.body["client_name"], paid.body["client_name"]);
    let status_only = c.put(&uri, json!({ "status": "paid" })).await;
    assert_eq!(status_only.status, StatusCode::OK);
    assert_eq!(status_only.body["total"], total);
    assert_eq!(
        status_only.body["line_items"].as_array().unwrap().len(),
        paid.body["line_items"].as_array().unwrap().len()
    );
}

/// The invoice as it should stay across a partial update: everything but
/// the fields the update sets, and `updated_at`.
fn without(inv: &Value, keys: &[&str]) -> Value {
    let mut v = inv.clone();
    let map = v.as_object_mut().unwrap();
    for k in keys.iter().chain(&["updated_at"]) {
        map.remove(*k);
    }
    v
}

/// A PUT without `line_items` changes only the fields it sends; one with them
/// (what the invoice builder sends) replaces the invoice as before.
#[sqlx::test(migrator = "MIGRATOR")]
async fn invoice_updates_without_line_items_keep_the_rest(pool: PgPool) {
    let c = chef(&pool, "Partial Kitchen").await;
    let (_, _, session) = basics(&c).await;
    let inv = c
        .post(&format!("/api/invoices/from-session/{session}"), json!({}))
        .await;
    assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
    let id = inv.body["id"].as_i64().unwrap();
    let uri = format!("/api/invoices/{id}");
    let before = c.get(&uri).await.body;
    assert_eq!(before["client_name"], "Jo");
    assert!(before["total"].as_f64().unwrap() > 0.0, "{before}");
    assert!(!before["line_items"].as_array().unwrap().is_empty());

    // Status only: the rest of the invoice, line items included, is untouched.
    let sent = c.put(&uri, json!({ "status": "sent" })).await;
    assert_eq!(sent.status, StatusCode::OK, "{}", sent.body);
    assert_eq!(sent.body["status"], "sent");
    assert_eq!(
        without(&sent.body, &["status"]),
        without(&before, &["status"])
    );
    assert_eq!(c.get(&uri).await.body["line_items"], before["line_items"]);

    // No client fields: the client's details and the amounts stay.
    let dated = c
        .put(
            &uri,
            json!({ "due_date": "2026-12-31", "message": "Thank you!" }),
        )
        .await;
    assert_eq!(dated.status, StatusCode::OK, "{}", dated.body);
    assert_eq!(dated.body["due_date"], "2026-12-31");
    assert_eq!(dated.body["message"], "Thank you!");
    assert_eq!(
        without(&dated.body, &["due_date", "message"]),
        without(&sent.body, &["due_date", "message"])
    );

    // A new tax rate alone: totals come from the saved line items.
    let taxed = c.put(&uri, json!({ "tax_rate": 10 })).await;
    assert_eq!(taxed.status, StatusCode::OK, "{}", taxed.body);
    let subtotal = before["subtotal"].as_f64().unwrap();
    assert_eq!(taxed.body["subtotal"], before["subtotal"]);
    assert_eq!(taxed.body["tax_rate"], 10.0);
    assert_eq!(
        taxed.body["tax_amount"].as_f64().unwrap(),
        (subtotal * 10.0).round() / 100.0
    );
    assert_eq!(
        taxed.body["total"].as_f64().unwrap(),
        subtotal + taxed.body["tax_amount"].as_f64().unwrap()
    );
    assert_eq!(taxed.body["line_items"], before["line_items"]);

    // A bad field is refused and nothing changes.
    let bad = c.put(&uri, json!({ "due_date": "someday" })).await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST, "{}", bad.body);
    assert_eq!(c.get(&uri).await.body["due_date"], "2026-12-31");
    // ...even alongside a good one: the status isn't saved either.
    let half = c
        .put(&uri, json!({ "status": "paid", "due_date": "someday" }))
        .await;
    assert_eq!(half.status, StatusCode::BAD_REQUEST, "{}", half.body);
    let unchanged = c.get(&uri).await.body;
    assert_eq!(unchanged["status"], "sent");
    assert_eq!(unchanged["paid_at"], Value::Null);
    assert_eq!(without(&unchanged, &[]), without(&taxed.body, &[]));

    // `line_items` that isn't a list is refused, not taken as "no lines".
    for line_items in [Value::Null, json!("none"), json!({ "description": "x" })] {
        let res = c
            .put(
                &uri,
                json!({ "line_items": line_items, "message": "gone?" }),
            )
            .await;
        assert_eq!(
            res.status,
            StatusCode::BAD_REQUEST,
            "{line_items}: {}",
            res.body
        );
        assert_eq!(res.body["code"], "VALIDATION_ERROR");
    }
    let kept = c.get(&uri).await.body;
    assert_eq!(kept["line_items"], before["line_items"]);
    assert_eq!(without(&kept, &[]), without(&taxed.body, &[]));

    // With line items, a new service fee or grocery total alone is saved but
    // the totals still come from the lines.
    let fee = c
        .put(&uri, json!({ "service_fee": 999, "grocery_total": 50 }))
        .await;
    assert_eq!(fee.status, StatusCode::OK, "{}", fee.body);
    assert_eq!(fee.body["service_fee"], 999.0);
    assert_eq!(fee.body["subtotal"], taxed.body["subtotal"]);
    assert_eq!(fee.body["total"], taxed.body["total"]);
    assert_eq!(fee.body["line_items"], before["line_items"]);

    // An invoice with no line items (an older one): totals from its fee and
    // groceries.
    let legacy = c
        .post(
            "/api/invoices",
            json!({ "client_name": "Old Client", "service_fee": 100, "grocery_total": 20 }),
        )
        .await;
    assert_eq!(legacy.status, StatusCode::CREATED, "{}", legacy.body);
    assert_eq!(legacy.body["total"], 120.0);
    let legacy_uri = format!("/api/invoices/{}", legacy.body["id"]);
    let legacy_taxed = c.put(&legacy_uri, json!({ "tax_rate": 10 })).await;
    assert_eq!(legacy_taxed.status, StatusCode::OK, "{}", legacy_taxed.body);
    assert_eq!(legacy_taxed.body["total"], 132.0);
    assert_eq!(legacy_taxed.body["client_name"], "Old Client");

    // The invoice builder's full form (with line_items) replaces the invoice,
    // as before: line items, totals and every field come from the body, and a
    // field it doesn't send is cleared.
    let form = json!({
        "status": "sent", "issue_date": "2026-11-03", "due_date": "2026-11-17",
        "client_name": "Jo Smith", "client_email": "jo@example.com", "client_phone": "",
        "client_address": "", "business_name": "Partial Kitchen", "chef_name": "",
        "chef_email": "", "chef_phone": "", "message": "", "internal_notes": "",
        "materials_cost": null, "tax_rate": 0, "invoice_number": before["invoice_number"],
        "line_items": [{ "description": "Dinner", "quantity": 2, "unit_price": 75, "amount": 150, "sort_order": 0 }],
    });
    let full = c.put(&uri, form).await;
    assert_eq!(full.status, StatusCode::OK, "{}", full.body);
    assert_eq!(full.body["client_name"], "Jo Smith");
    assert_eq!(full.body["message"], "");
    assert_eq!(full.body["due_date"], "2026-11-17");
    assert_eq!(full.body["subtotal"], 150.0);
    assert_eq!(full.body["total"], 150.0);
    assert_eq!(full.body["session_date_label"], "");
    let lines = full.body["line_items"].as_array().unwrap();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["description"], "Dinner");
    assert_eq!(lines[0]["amount"], 150.0);
    // An empty line_items list still clears them (a full body).
    let emptied = c
        .put(&uri, json!({ "line_items": [], "service_fee": 0 }))
        .await;
    assert_eq!(emptied.status, StatusCode::OK, "{}", emptied.body);
    assert_eq!(emptied.body["line_items"], json!([]));
    assert_eq!(emptied.body["total"], 0.0);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn invoice_from_session_is_idempotent(pool: PgPool) {
    let c = chef(&pool, "Once Kitchen").await;
    let (_, _, session) = basics(&c).await;
    let uri = format!("/api/invoices/from-session/{session}");
    let results = c.concurrently(6, || post(&uri, json!({}))).await;
    let ids: std::collections::BTreeSet<i64> = results
        .iter()
        .map(|r| {
            assert!(r.status.is_success(), "{} {}", r.status, r.body);
            r.body["id"].as_i64().unwrap()
        })
        .collect();
    assert_eq!(ids.len(), 1, "one invoice per session");
    assert_eq!(
        results
            .iter()
            .filter(|r| r.status == StatusCode::CREATED)
            .count(),
        1
    );
    // Once that invoice is void, a new one can be made.
    let first = *ids.iter().next().unwrap();
    c.put(
        &format!("/api/invoices/{first}"),
        json!({ "status": "void" }),
    )
    .await;
    let again = c.post(&uri, json!({})).await;
    assert_eq!(again.status, StatusCode::CREATED);
    assert_ne!(again.body["id"].as_i64().unwrap(), first);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn absurd_amounts_never_crash_the_server(pool: PgPool) {
    let c = chef(&pool, "Overflow Kitchen").await;
    for body in [
        json!({ "tax_rate": 1e20, "line_items": [{ "description": "a", "amount": 10 }] }),
        json!({ "line_items": [{ "description": "a", "amount": 1e27 }] }),
        json!({ "line_items": [{ "description": "a", "amount": 1e17 },
                               { "description": "b", "amount": 1e17 }] }),
        json!({ "service_fee": 1e17, "grocery_total": 1e17 }),
    ] {
        let res = c.post("/api/invoices", body.clone()).await;
        // Rejected (or stored), but always a JSON answer, never a dropped
        // connection.
        assert!(res.body.is_object(), "{body}: {} {}", res.status, res.body);
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn concurrent_pdfs_dont_starve_the_pool(pool: PgPool) {
    let c = chef(&pool, "Busy Kitchen").await;
    let (_, _, session) = basics(&c).await;
    // More concurrent requests than the pool has connections: each holds a
    // tenant transaction while it checks its rate limit.
    let n = pool.options().get_max_connections() as usize + 2;
    let uri = format!("/api/sessions/{session}/pdf");
    let results = c.concurrently(n, || get(&uri)).await;
    for r in &results {
        assert!(
            r.status == StatusCode::OK || r.status == StatusCode::TOO_MANY_REQUESTS,
            "{} {}",
            r.status,
            r.body
        );
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_is_cash_basis_by_month(pool: PgPool) {
    let c = chef(&pool, "Books Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Bo" })).await.body["id"]
        .as_i64()
        .unwrap();
    // Sessions: cost counts unless cancelled; other years don't count.
    for (date, cost, status) in [
        ("2024-03-10", 40, "Completed"),
        ("2024-03-20", 99, "Cancelled"),
        ("2024-04-01", 10, "Completed"),
        ("2023-03-10", 500, "Completed"),
    ] {
        let s = c
            .post(
                "/api/sessions",
                json!({ "client_id": cid, "session_date": date, "ingredient_cost": cost }),
            )
            .await;
        sqlx::query("UPDATE sessions SET status = $2 WHERE id = $1")
            .bind(s.body["id"].as_i64().unwrap())
            .bind(status)
            .execute(&pool)
            .await
            .unwrap();
    }
    // Invoices: only paid, undeleted ones count, in the month paid.
    for (status, paid_at, deleted) in [
        ("paid", "2024-03-15 12:00:00+00", false),
        ("paid", "2024-03-16 12:00:00+00", true),
        ("void", "2024-03-17 12:00:00+00", false),
        ("sent", "2024-03-18 12:00:00+00", false),
        ("paid", "2023-03-15 12:00:00+00", false),
    ] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "client_id": cid, "status": "sent",
                        "line_items": [{ "quantity": 1, "unit_price": 300 }] }),
            )
            .await;
        sqlx::query(
            "UPDATE invoices SET status = $2, paid_at = $3::timestamptz, subtotal = 300,
                    tax_amount = 30, total = 330,
                    deleted_at = CASE WHEN $4 THEN now() END
              WHERE id = $1",
        )
        .bind(inv.body["id"].as_i64().unwrap())
        .bind(status)
        .bind(paid_at)
        .bind(deleted)
        .execute(&pool)
        .await
        .unwrap();
    }

    let r = c.get("/api/costs/pnl?year=2024").await;
    assert_eq!(r.status, StatusCode::OK);
    let r = r.body;
    assert_eq!(r["year"], 2024);
    assert_eq!(r["months"].as_array().unwrap().len(), 12);
    let mar = &r["months"][2];
    assert_eq!(mar["month"], 3);
    assert_eq!(mar["revenue"], 300.0, "{mar}");
    assert_eq!(mar["sales_tax"], 30.0);
    assert_eq!(mar["ingredient_costs"], 40.0);
    assert_eq!(mar["net"], 260.0);
    assert_eq!(mar["invoices_paid"], 1);
    assert_eq!(mar["sessions"], 1);
    let apr = &r["months"][3];
    assert_eq!(apr["revenue"], 0.0);
    assert_eq!(apr["net"], -10.0);
    assert_eq!(r["totals"]["revenue"], 300.0);
    assert_eq!(r["totals"]["ingredient_costs"], 50.0);
    assert_eq!(r["totals"]["net"], 250.0);

    let bad = c.get("/api/costs/pnl?year=abc").await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);

    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await;
    assert_eq!(csv.status, StatusCode::OK);
    assert!(
        csv.headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("pnl-2024.csv")
    );
    let lines: Vec<&str> = csv.text.lines().collect();
    assert_eq!(lines.len(), 15, "{}", csv.text);
    assert_eq!(
        lines[3],
        "\"March 2024\",\"300\",\"40\",\"260\",\"30\",\"1\",\"1\",\"0\",\"0\",\"260\",\"0\""
    );
    assert!(lines[13].starts_with("\"Total 2024\",\"300\",\"50\",\"250\""));
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_subtracts_materials_of_paid_invoices_without_a_session(pool: PgPool) {
    let c = chef(&pool, "Cake Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Bo" })).await.body["id"]
        .as_i64()
        .unwrap();
    let sid = c
        .post(
            "/api/sessions",
            json!({ "client_id": cid, "session_date": "2024-03-10", "ingredient_cost": 40 }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let lines = json!([{ "quantity": 1, "unit_price": 300 }]);
    let mut paid_id = 0;
    for (status, paid_at, session, materials) in [
        ("paid", "2024-03-15 12:00:00+00", None, json!(75.25)),
        // Paid in April: counts there, with its revenue.
        ("paid", "2024-04-02 12:00:00+00", None, json!(10)),
        // No cost recorded.
        ("paid", "2024-03-16 12:00:00+00", None, Value::Null),
        // Has a session, whose $40 already counts.
        ("paid", "2024-03-17 12:00:00+00", Some(sid), json!(999)),
        // Not paid, or voided.
        ("sent", "2024-03-18 12:00:00+00", None, json!(999)),
        ("void", "2024-03-19 12:00:00+00", None, json!(999)),
    ] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "status": "sent", "session_id": session,
                        "materials_cost": materials, "line_items": lines }),
            )
            .await;
        assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
        let id = inv.body["id"].as_i64().unwrap();
        sqlx::query("UPDATE invoices SET status = $2, paid_at = $3::timestamptz WHERE id = $1")
            .bind(id)
            .bind(status)
            .bind(paid_at)
            .execute(&pool)
            .await
            .unwrap();
        if paid_id == 0 {
            paid_id = id;
        }
    }
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    let mar = &r["months"][2];
    assert_eq!(mar["revenue"], 900.0, "{mar}");
    assert_eq!(mar["ingredient_costs"], 115.25, "$40 session + $75.25 cake");
    assert_eq!(mar["net"], 784.75);
    assert_eq!(r["months"][3]["ingredient_costs"], 10.0);
    assert_eq!(r["totals"]["ingredient_costs"], 125.25);
    assert_eq!(r["totals"]["net"], 1074.75);
    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await.text;
    assert_eq!(
        csv.lines().nth(3).unwrap(),
        "\"March 2024\",\"900\",\"115.25\",\"784.75\",\"0\",\"3\",\"1\",\"0\",\"0\",\"784.75\",\"0\""
    );

    // The cost can be corrected after payment; the amounts still can't.
    let url = format!("/api/invoices/{paid_id}");
    let fixed = c.put(&url, json!({ "materials_cost": 80 })).await;
    assert_eq!(fixed.status, StatusCode::OK, "{}", fixed.body);
    assert_eq!(fixed.body["materials_cost"], 80.0);
    assert_eq!(fixed.body["total"], 300.0);
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["months"][2]["ingredient_costs"], 120.0);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn invoice_materials_cost_is_validated_and_kept(pool: PgPool) {
    let c = chef(&pool, "Cake Kitchen").await;
    let lines = json!([{ "quantity": 1, "unit_price": 100 }]);
    for bad in [
        json!(-1),
        json!("about 5"),
        json!(1_000_001),
        json!([5]),
        json!(true),
    ] {
        let r = c
            .post(
                "/api/invoices",
                json!({ "line_items": lines, "materials_cost": bad }),
            )
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let inv = c
        .post(
            "/api/invoices",
            json!({ "line_items": lines, "materials_cost": 12.345 }),
        )
        .await
        .body;
    assert_eq!(inv["materials_cost"], 12.35, "rounded to cents");
    let url = format!("/api/invoices/{}", inv["id"]);

    // A save that doesn't mention it (an open tab from before) keeps it.
    let kept = c.put(&url, json!({ "line_items": lines })).await.body;
    assert_eq!(kept["materials_cost"], 12.35);
    let bad = c
        .put(&url, json!({ "line_items": lines, "materials_cost": -5 }))
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    let zero = c
        .put(&url, json!({ "line_items": lines, "materials_cost": 0 }))
        .await
        .body;
    assert_eq!(zero["materials_cost"], 0.0);
    let cleared = c
        .put(&url, json!({ "line_items": lines, "materials_cost": null }))
        .await
        .body;
    assert_eq!(cleared["materials_cost"], Value::Null);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_months_and_years_follow_the_account_time_zone(pool: PgPool) {
    // UTC-8 in winter, UTC-7 in summer.
    let c = chef(&pool, "Coast Kitchen").await;
    let set = c
        .put(
            "/api/settings",
            json!({ "timezone": "America/Los_Angeles" }),
        )
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    let cid = c.post("/api/clients", json!({ "name": "Lu" })).await.body["id"]
        .as_i64()
        .unwrap();
    // UTC instants that fall in an earlier local month or year.
    for paid_at in [
        "2024-04-01 03:00:00+00", // 2024-03-31 20:00 local: March
        "2025-01-01 05:00:00+00", // 2024-12-31 21:00 local: December 2024
        "2024-01-01 07:00:00+00", // 2023-12-31 23:00 local: not in 2024
    ] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "client_id": cid, "status": "sent",
                        "line_items": [{ "quantity": 1, "unit_price": 100 }] }),
            )
            .await;
        sqlx::query(
            "UPDATE invoices SET status = 'paid', paid_at = $2::timestamptz, subtotal = 100
              WHERE id = $1",
        )
        .bind(inv.body["id"].as_i64().unwrap())
        .bind(paid_at)
        .execute(&pool)
        .await
        .unwrap();
    }
    // Deposits: only paid ones, from inquiries that weren't deleted, in the local year.
    for (status, paid_at, deleted, amount) in [
        ("paid", "2024-06-01 12:00:00+00", false, 50),
        ("paid_offline", "2025-01-01 05:00:00+00", false, 25), // still 2024 locally
        ("paid", "2024-06-02 12:00:00+00", true, 1000),
        ("refunded", "2024-06-03 12:00:00+00", false, 1000),
        ("paid", "2024-01-01 07:00:00+00", false, 1000), // 2023 locally
    ] {
        sqlx::query(
            "INSERT INTO client_intakes
               (account_id, name, payment_status, booking_fee_amount, booking_fee_paid_at, deleted_at)
             VALUES ($1, 'Lead', $2, $3, $4::timestamptz, CASE WHEN $5 THEN now() END)",
        )
        .bind(c.id)
        .bind(status)
        .bind(rust_decimal::Decimal::from(amount))
        .bind(paid_at)
        .bind(deleted)
        .execute(&pool)
        .await
        .unwrap();
    }

    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["months"][2]["revenue"], 100.0, "March: {r}");
    assert_eq!(r["months"][3]["revenue"], 0.0, "not April");
    assert_eq!(r["months"][11]["revenue"], 100.0, "December");
    assert_eq!(
        r["months"][0]["revenue"], 0.0,
        "2023's payment isn't in January"
    );
    assert_eq!(r["totals"]["revenue"], 200.0);
    assert_eq!(r["deposits_received"], 75.0);
    let r2023 = c.get("/api/costs/pnl?year=2023").await.body;
    assert_eq!(r2023["months"][11]["revenue"], 100.0);
    assert_eq!(r2023["deposits_received"], 1000.0);
}

/// Creates a session for `client` on `date` with the given body fields and
/// returns it.
async fn mileage_session(c: &Chef, client: i64, date: &str, extra: Value) -> Value {
    let mut body = json!({ "client_id": client, "session_date": date, "status": "Completed" });
    for (k, v) in extra.as_object().unwrap() {
        body[k] = v.clone();
    }
    let r = c.post("/api/sessions", body).await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    r.body
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn session_miles_are_validated_and_kept(pool: PgPool) {
    let c = chef(&pool, "Road Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Mo" })).await.body["id"]
        .as_i64()
        .unwrap();
    for bad in [
        json!(-1),
        json!(10_000.5),
        json!("about 12"),
        json!("1e3"),
        json!([3]),
        json!(true),
    ] {
        let r = c
            .post(
                "/api/sessions",
                json!({ "client_id": cid, "miles_driven": bad }),
            )
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
    }
    let s = mileage_session(&c, cid, "2024-05-01", json!({ "miles_driven": "12.34" })).await;
    assert_eq!(s["miles_driven"], 12.3, "a tenth of a mile");
    assert!(
        s.get("mileage_rate").is_none(),
        "sessions store miles only: {s}"
    );
    let none = mileage_session(&c, cid, "2024-05-02", json!({})).await;
    assert_eq!(none["miles_driven"], Value::Null);
    let url = format!("/api/sessions/{}", s["id"]);

    // Saves that don't mention miles keep them; bad values are refused.
    let kept = c
        .put(&url, json!({ "chef_notes": "gate code 12" }))
        .await
        .body;
    assert_eq!(kept["miles_driven"], 12.3);
    let bad = c.put(&url, json!({ "miles_driven": -3 })).await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    let zero = c.put(&url, json!({ "miles_driven": 0 })).await.body;
    assert_eq!(zero["miles_driven"], 0.0);
    let cleared = c.put(&url, json!({ "miles_driven": "" })).await.body;
    assert_eq!(cleared["miles_driven"], Value::Null);
    assert_eq!(c.get(&url).await.body["miles_driven"], Value::Null);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn mileage_rates_are_per_year_optional_and_validated(pool: PgPool) {
    let c = chef(&pool, "Road Kitchen").await;
    // No default: a new account has no rate for any year.
    let fresh = c.get("/api/settings").await.body;
    assert_eq!(fresh["mileage_rates"], json!({}));
    assert_eq!(fresh["mileage_years"], json!([]));
    for bad in [
        json!(0.655),
        json!("0.655"),
        json!([0.655]),
        json!({ "1999": 0.5 }),
        json!({ "2101": 0.5 }),
        json!({ "24": 0.5 }),
        json!({ "this year": 0.5 }),
        json!({ "2025": -0.01 }),
        json!({ "2025": 10.01 }),
        json!({ "2025": "70 cents" }),
        json!({ "2025": {} }),
    ] {
        let r = c
            .put("/api/settings", json!({ "mileage_rates": bad }))
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
    }
    assert_eq!(
        c.get("/api/settings").await.body["mileage_rates"],
        json!({}),
        "nothing was saved"
    );
    let r = c
        .put(
            "/api/settings",
            json!({ "mileage_rates": { "2024": "0.655" } }),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["mileage_rates"], json!({ "2024": 0.655 }));
    // A save names only the years it changes; the others keep their rate.
    let r = c
        .put(
            "/api/settings",
            json!({ "mileage_rates": { "2025": 0.70049 } }),
        )
        .await;
    assert_eq!(
        r.body["mileage_rates"],
        json!({ "2024": 0.655, "2025": 0.7 }),
        "a tenth of a cent"
    );
    // Other saves leave them alone; blank clears one year, null every year.
    let r = c.put("/api/settings", json!({ "chef_name": "Ro" })).await;
    assert_eq!(
        r.body["mileage_rates"],
        json!({ "2024": 0.655, "2025": 0.7 })
    );
    let r = c
        .put(
            "/api/settings",
            json!({ "mileage_rates": { "2024": "", "2026": 0 } }),
        )
        .await;
    assert_eq!(r.body["mileage_rates"], json!({ "2025": 0.7, "2026": 0.0 }));
    let r = c
        .put("/api/settings", json!({ "mileage_rates": null }))
        .await;
    assert_eq!(r.body["mileage_rates"], json!({}));
    // At most 50 years.
    let fifty_one: serde_json::Map<String, Value> =
        (2000..2051).map(|y| (y.to_string(), json!(0.5))).collect();
    let r = c
        .put("/api/settings", json!({ "mileage_rates": fifty_one }))
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    assert!(
        r.body["error"].as_str().unwrap().contains("50 years"),
        "{}",
        r.body
    );
    // The public booking page never shows them.
    let r = c
        .put("/api/settings", json!({ "mileage_rates": { "2025": 0.5 } }))
        .await;
    let slug = r.body["slug"].as_str().unwrap().to_string();
    let public = c.get(&format!("/api/public/{slug}/settings")).await.body;
    assert!(public.get("mileage_rates").is_none(), "{public}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn first_mileage_saves_of_different_years_all_stick(pool: PgPool) {
    let c = chef(&pool, "Road Kitchen").await;
    // An account with no settings row yet: the save has to create the row
    // before it locks it, or simultaneous saves each merge into an empty set
    // and only the last one's year is kept.
    sqlx::query("DELETE FROM settings WHERE account_id = $1")
        .bind(c.id)
        .execute(&pool)
        .await
        .unwrap();
    let next = std::sync::atomic::AtomicI32::new(2020);
    let results = c
        .concurrently(6, || {
            let year = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            put(
                "/api/settings",
                json!({ "mileage_rates": { (year.to_string()): 0.5 } }),
            )
        })
        .await;
    for r in &results {
        assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    }
    assert_eq!(
        c.get("/api/settings").await.body["mileage_rates"],
        json!({ "2020": 0.5, "2021": 0.5, "2022": 0.5, "2023": 0.5, "2024": 0.5, "2025": 0.5 })
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_counts_each_years_miles_at_that_years_rate(pool: PgPool) {
    let c = chef(&pool, "Road Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Mo" })).await.body["id"]
        .as_i64()
        .unwrap();
    let rates = |v: Value| c.put("/api/settings", json!({ "mileage_rates": v }));
    // A typo'd 2024 rate ($6.55 for $0.655), fixed below.
    rates(json!({ "2023": 0.6, "2024": 6.55 })).await;
    // Month boundaries: by session date. Cancelled sessions and other years don't count.
    let march = mileage_session(
        &c,
        cid,
        "2024-03-31",
        json!({ "miles_driven": 42.5, "ingredient_cost": 20 }),
    )
    .await;
    mileage_session(&c, cid, "2024-04-01", json!({ "miles_driven": 10 })).await;
    let cancelled = mileage_session(&c, cid, "2024-03-15", json!({ "miles_driven": 100 })).await;
    c.put(
        &format!("/api/sessions/{}", cancelled["id"]),
        json!({ "status": "Cancelled" }),
    )
    .await;
    mileage_session(&c, cid, "2023-12-31", json!({ "miles_driven": 50 })).await;
    mileage_session(&c, cid, "2024-01-01", json!({})).await;
    let march_url = format!("/api/sessions/{}", march["id"]);
    let fixed = c.put(&march_url, json!({ "miles_driven": 40 })).await.body;
    assert_eq!(fixed["miles_driven"], 40.0);
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["months"][2]["mileage"], 262.0, "40 mi at the typo");
    // Settings lists the years that have miles (not the Cancelled session's).
    assert_eq!(
        c.get("/api/settings").await.body["mileage_years"],
        json!([2024, 2023])
    );

    // Fixing the year's rate corrects every session already entered for it.
    rates(json!({ "2024": "0.655" })).await;
    // A new year's rate, then December's miles entered late: they still get
    // their own year's rate, not the newest one.
    rates(json!({ "2025": 0.70 })).await;
    mileage_session(&c, cid, "2024-12-20", json!({ "miles_driven": 10 })).await;

    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["year_mileage_rate"], 0.655);
    let mar = &r["months"][2];
    assert_eq!(mar["miles"], 40.0, "{mar}");
    assert_eq!(mar["mileage"], 26.2, "40 mi at $0.655");
    assert_eq!(mar["net"], -20.0, "net is still before mileage");
    assert_eq!(mar["net_after_mileage"], -46.2);
    assert_eq!(mar["miles_without_rate"], 0.0);
    let apr = &r["months"][3];
    assert_eq!(apr["miles"], 10.0, "{apr}");
    assert_eq!(apr["mileage"], 6.55);
    let dec = &r["months"][11];
    assert_eq!(dec["miles"], 10.0, "{dec}");
    assert_eq!(
        dec["mileage"], 6.55,
        "the late entry at 2024's rate, not 2025's"
    );
    assert_eq!(r["months"][0]["miles"], 0.0, "2023's trip isn't in January");
    assert_eq!(r["totals"]["miles"], 60.0);
    assert_eq!(r["totals"]["mileage"], 39.3);
    assert_eq!(r["totals"]["net"], -20.0);
    assert_eq!(r["totals"]["net_after_mileage"], -59.3);
    assert_eq!(r["totals"]["miles_without_rate"], 0.0);
    let r2023 = c.get("/api/costs/pnl?year=2023").await.body;
    assert_eq!(r2023["year_mileage_rate"], 0.6);
    assert_eq!(r2023["months"][11]["miles"], 50.0);
    assert_eq!(r2023["months"][11]["mileage"], 30.0, "50 at $0.60");

    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await.text;
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(
        lines[0],
        "Month,Revenue,Ingredient Costs,Net,Sales Tax Collected,Invoices Paid,Sessions,Miles,Mileage,Net After Mileage,Other Expenses"
    );
    assert_eq!(
        lines[3],
        "\"March 2024\",\"0\",\"20\",\"-20\",\"0\",\"0\",\"1\",\"40\",\"26.2\",\"-46.2\",\"0\""
    );
    assert!(
        lines[13].ends_with(",\"60\",\"39.3\",\"-59.3\",\"0\""),
        "{}",
        lines[13]
    );
    assert_eq!(lines.len(), 15, "no unpriced-miles line: {csv}");

    // Changing one year's rate changes only that year.
    rates(json!({ "2025": 0.9, "2023": 0.5 })).await;
    let again = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(again["totals"]["mileage"], 39.3);
    let r2023 = c.get("/api/costs/pnl?year=2023").await.body;
    assert_eq!(r2023["months"][11]["mileage"], 25.0, "50 at $0.50");

    // Rounded to cents per session: two half-cent trips are 2¢, not 1¢.
    rates(json!({ "2022": 0.01 })).await;
    for _ in 0..2 {
        mileage_session(&c, cid, "2022-05-05", json!({ "miles_driven": 0.5 })).await;
    }
    let r2022 = c.get("/api/costs/pnl?year=2022").await.body;
    assert_eq!(r2022["months"][4]["miles"], 1.0);
    assert_eq!(r2022["months"][4]["mileage"], 0.02);

    // A copy brings the miles (and only the miles).
    let copy = c
        .post(&format!("{march_url}/clone"), json!({ "days_offset": 7 }))
        .await
        .body;
    assert_eq!(copy["miles_driven"], 40.0, "{copy}");
    assert!(copy.get("mileage_rate").is_none(), "{copy}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_miles_count_at_zero_while_their_year_has_no_rate(pool: PgPool) {
    let c = chef(&pool, "Road Kitchen").await;
    let cid = c.post("/api/clients", json!({ "name": "Mo" })).await.body["id"]
        .as_i64()
        .unwrap();
    // Another year's rate doesn't count for 2024.
    c.put("/api/settings", json!({ "mileage_rates": { "2023": 0.6 } }))
        .await;
    mileage_session(&c, cid, "2024-05-10", json!({ "miles_driven": 30 })).await;
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["year_mileage_rate"], Value::Null);
    let may = &r["months"][4];
    assert_eq!(may["miles"], 30.0, "{may}");
    assert_eq!(may["mileage"], 0.0);
    assert_eq!(may["miles_without_rate"], 30.0);
    assert_eq!(r["totals"]["miles_without_rate"], 30.0);
    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await.text;
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(lines.len(), 16, "{csv}");
    assert_eq!(
        lines[15],
        "\"Miles with no mileage rate (counted at $0)\",\"30\""
    );

    // Setting the year's rate counts them at it.
    c.put("/api/settings", json!({ "mileage_rates": { "2024": 0.5 } }))
        .await;
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["year_mileage_rate"], 0.5);
    assert_eq!(r["months"][4]["mileage"], 15.0);
    assert_eq!(r["totals"]["miles_without_rate"], 0.0);

    // A $0 rate is a rate: the miles count as $0 and nothing asks for one.
    c.put("/api/settings", json!({ "mileage_rates": { "2024": 0 } }))
        .await;
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["year_mileage_rate"], 0.0);
    assert_eq!(r["totals"]["mileage"], 0.0);
    assert_eq!(r["totals"]["miles_without_rate"], 0.0);
    let csv = c.get("/api/costs/pnl/export-csv?year=2024").await.text;
    assert_eq!(csv.lines().count(), 15, "{csv}");

    // Clearing the year's rate puts them back at $0, waiting for one.
    c.put("/api/settings", json!({ "mileage_rates": { "2024": "" } }))
        .await;
    let r = c.get("/api/costs/pnl?year=2024").await.body;
    assert_eq!(r["year_mileage_rate"], Value::Null);
    assert_eq!(r["totals"]["miles_without_rate"], 30.0);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn pnl_mileage_counts_sessions_up_to_today_in_the_account_time_zone(pool: PgPool) {
    // UTC+14: its date is ahead of the server's UTC date for most of the day.
    let c = chef(&pool, "Island Kitchen").await;
    let (today, tomorrow): (chrono::NaiveDate, chrono::NaiveDate) = sqlx::query_as(
        "SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date,
                (now() AT TIME ZONE 'Pacific/Kiritimati')::date + 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let year = |d: chrono::NaiveDate| d.format("%Y").to_string();
    c.put(
        "/api/settings",
        json!({
            "timezone": "Pacific/Kiritimati",
            "mileage_rates": { year(today): 1, year(tomorrow): 1 }
        }),
    )
    .await;
    let cid = c.post("/api/clients", json!({ "name": "Ki" })).await.body["id"]
        .as_i64()
        .unwrap();
    let fmt = |d: chrono::NaiveDate| d.format("%Y-%m-%d").to_string();
    mileage_session(&c, cid, &fmt(today), json!({ "miles_driven": 7 })).await;
    mileage_session(&c, cid, &fmt(tomorrow), json!({ "miles_driven": 100 })).await;
    let r = c
        .get(&format!("/api/costs/pnl?year={}", year(today)))
        .await
        .body;
    assert_eq!(
        r["totals"]["miles"], 7.0,
        "today counts, tomorrow doesn't: {r}"
    );
    assert_eq!(r["totals"]["mileage"], 7.0);
}

/// The seeded starter library's id for `name`, after seeding this account.
async fn seeded_recipe(c: &Chef, name: &str) -> i64 {
    let seed = c
        .post("/api/onboarding/seed", json!({ "starter_library": true }))
        .await;
    assert_eq!(seed.status, StatusCode::OK, "{}", seed.body);
    let recipes = c.get("/api/recipes").await.body;
    recipes
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == name)
        .and_then(|r| r["id"].as_i64())
        .unwrap_or_else(|| panic!("{name} not seeded"))
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn session_save_rejects_unacknowledged_allergen_conflict(pool: PgPool) {
    let c = chef(&pool, "Allergen Kitchen").await;
    // Ricotta and mozzarella (Dairy), lasagna noodles (Gluten).
    let lasagna = seeded_recipe(&c, "Roasted Vegetable Lasagna").await;
    let dairy = c
        .post(
            "/api/clients",
            json!({ "name": "Dana", "allergens": ["Dairy", "Sesame"] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let none = c.post("/api/clients", json!({ "name": "Nell" })).await.body["id"]
        .as_i64()
        .unwrap();
    let conflict = |res: &common::TestResponse| {
        assert_eq!(res.status, StatusCode::CONFLICT, "{}", res.body);
        assert_eq!(res.body["code"], "ALLERGEN_CONFLICT");
        assert_eq!(res.body["allergens"], json!(["Dairy"]));
        assert_eq!(
            res.body["recipes"],
            json!([{ "id": lasagna, "name": "Roasted Vegetable Lasagna", "allergens": ["Dairy"] }])
        );
    };

    // Create: refused, and nothing is saved.
    let res = c
        .post(
            "/api/sessions",
            json!({ "client_id": dairy, "recipe_ids": [lasagna] }),
        )
        .await;
    conflict(&res);
    let list = c
        .get(&format!("/api/sessions?client_id={dairy}"))
        .await
        .body;
    assert_eq!(list, json!([]));

    // Acknowledged: saved.
    let ok = c
        .post(
            "/api/sessions",
            json!({ "client_id": dairy, "recipe_ids": [lasagna], "allergen_acknowledged": true }),
        )
        .await;
    assert_eq!(ok.status, StatusCode::CREATED, "{}", ok.body);

    // No conflict: a client without that allergy needs no acknowledgment.
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": none, "recipe_ids": [lasagna] }),
        )
        .await;
    assert_eq!(session.status, StatusCode::CREATED, "{}", session.body);
    let session = session.body["id"].as_i64().unwrap();

    // Update: moving the session to the Dairy client is re-checked…
    let res = c
        .put(
            &format!("/api/sessions/{session}"),
            json!({ "client_id": dairy }),
        )
        .await;
    conflict(&res);
    let d = c.get(&format!("/api/sessions/{session}")).await.body;
    assert_eq!(d["client_id"], none, "a refused update changes nothing");
    // …and so is a new dish list.
    let empty = c
        .post(
            "/api/sessions",
            json!({ "client_id": dairy, "recipe_ids": [] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let res = c
        .put(
            &format!("/api/sessions/{empty}"),
            json!({ "recipe_ids": [lasagna] }),
        )
        .await;
    conflict(&res);
    // Other edits to an acknowledged session aren't blocked.
    let acked = ok.body["id"].as_i64().unwrap();
    let res = c
        .put(
            &format!("/api/sessions/{acked}"),
            json!({ "status": "Confirmed" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);

    // Replace dishes: re-checked too.
    let res = c
        .post(
            &format!("/api/sessions/{empty}/dishes"),
            json!({ "recipe_ids": [lasagna] }),
        )
        .await;
    conflict(&res);
    let d = c.get(&format!("/api/sessions/{empty}")).await.body;
    assert_eq!(d["dishes"], json!([]));
    let res = c
        .post(
            &format!("/api/sessions/{empty}/dishes"),
            json!({ "recipe_ids": [lasagna], "allergen_acknowledged": true }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn recipe_list_flags_allergens_and_save_refuses_the_lasagna(pool: PgPool) {
    let c = chef(&pool, "Lasagna Kitchen").await;
    let lasagna = seeded_recipe(&c, "Roasted Vegetable Lasagna").await;

    // The list carries each recipe's detected allergens, from its ingredients
    // (the list has no ingredients itself, so the client can't work them out).
    let recipes = c.get("/api/recipes").await.body;
    let flagged = |name: &str| -> serde_json::Value {
        recipes
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == name)
            .unwrap_or_else(|| panic!("{name} missing"))["allergens"]
            .clone()
    };
    let lasagna_flags = flagged("Roasted Vegetable Lasagna");
    assert!(
        lasagna_flags
            .as_array()
            .is_some_and(|a| a.contains(&json!("Dairy")) && a.contains(&json!("Gluten"))),
        "lasagna should be flagged Dairy and Gluten, got {lasagna_flags}"
    );
    assert!(
        recipes
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["allergens"].is_array())
    );

    // A client allergic to dairy and gluten: refused without an override…
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Dana", "allergens": ["Dairy", "Gluten"] }),
        )
        .await
        .body["id"]
        .as_i64()
        .unwrap();
    let res = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "recipe_ids": [lasagna] }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT, "{}", res.body);
    assert_eq!(res.body["code"], "ALLERGEN_CONFLICT");
    assert_eq!(res.body["allergens"], json!(["Dairy", "Gluten"]));
    // …and saved with one.
    let ok = c
        .post(
            "/api/sessions",
            json!({ "client_id": client, "recipe_ids": [lasagna], "allergen_acknowledged": true }),
        )
        .await;
    assert_eq!(ok.status, StatusCode::CREATED, "{}", ok.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn the_overdue_list_matches_the_overdue_count(pool: PgPool) {
    // GET /api/invoices?status=overdue lists what the dashboard counts:
    // sent, unpaid and due before the account's local today (UTC+14 here,
    // whose date is ahead of UTC's), the longest overdue first.
    let c = chef(&pool, "Overdue Kitchen").await;
    c.put("/api/settings", json!({ "timezone": "Pacific/Kiritimati" }))
        .await;
    let today = today_at(14);
    let day = chrono::Duration::days(1);
    let client = c.post("/api/clients", json!({ "name": "Ola" })).await;
    let cid = client.body["id"].as_i64().unwrap();
    let mut ids = HashMap::new();
    for (label, status, due) in [
        ("week", "sent", Some(today - day * 7)),
        ("yesterday", "sent", Some(today - day)),
        ("today", "sent", Some(today)),
        ("draft", "draft", Some(today - day * 3)),
        ("paid", "paid", Some(today - day * 3)),
        ("void", "void", Some(today - day * 3)),
        ("no date", "sent", None),
    ] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "client_id": cid, "status": status,
                        "due_date": due.map(|d| d.to_string()),
                        "line_items": [{ "quantity": 1, "unit_price": 10 }] }),
            )
            .await;
        assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
        ids.insert(inv.body["id"].as_i64().unwrap(), label);
    }
    let res = c.get("/api/invoices?status=overdue").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let listed: Vec<&str> = res
        .body
        .as_array()
        .unwrap()
        .iter()
        .map(|i| ids[&i["id"].as_i64().unwrap()])
        .collect();
    assert_eq!(listed, vec!["week", "yesterday"]);
    let s = c.get("/api/costs/summary").await.body;
    assert_eq!(s["overdue_count"], listed.len(), "{s}");

    // Another account's overdue invoice isn't in this list, and theirs
    // doesn't show this one.
    let other = chef(&pool, "Other Kitchen").await;
    let oc = other.post("/api/clients", json!({ "name": "Oz" })).await;
    other
        .post(
            "/api/invoices",
            json!({ "client_id": oc.body["id"], "status": "sent",
                    "due_date": (today_at(0) - day * 30).to_string() }),
        )
        .await;
    let again = c.get("/api/invoices?status=overdue").await.body;
    assert_eq!(again.as_array().unwrap().len(), 2, "{again}");
    let theirs = other.get("/api/invoices?status=overdue").await.body;
    assert_eq!(theirs.as_array().unwrap().len(), 1, "{theirs}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_draft_invoice_is_not_owed_or_overdue(pool: PgPool) {
    // Like accounts receivable: a draft hasn't reached the client, so the
    // invoiced, outstanding and overdue figures count sent invoices only.
    let c = chef(&pool, "Draft Kitchen").await;
    let client = c.post("/api/clients", json!({ "name": "Dana" })).await;
    let cid = client.body["id"].as_i64().unwrap();
    let yesterday = today_at(0) - chrono::Duration::days(1);
    for (status, price) in [("draft", 40), ("sent", 10)] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "client_id": cid, "status": status, "due_date": yesterday.to_string(),
                        "line_items": [{ "quantity": 1, "unit_price": price }] }),
            )
            .await;
        assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
    }
    let s = c.get("/api/costs/summary").await.body;
    assert_eq!(s["outstanding_total"], 10.0, "{s}");
    assert_eq!(s["invoiced_total"], 10.0, "{s}");
    assert_eq!(s["overdue_count"], 1, "{s}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn planner_takes_serving_sizes_from_1_to_100(pool: PgPool) {
    let c = chef(&pool, "Serving Kitchen").await;
    let (_, recipe, _) = basics(&c).await;
    for bad in [json!(0), json!(-2), json!(101), json!("lots")] {
        let res = c
            .post(
                "/api/planner/ingredients",
                json!({ "recipe_ids": [recipe], "serving_size": bad }),
            )
            .await;
        assert_eq!(res.status, StatusCode::BAD_REQUEST, "{bad}: {}", res.body);
    }
    for ok in [json!(1), json!("8"), json!(100), serde_json::Value::Null] {
        let res = c
            .post(
                "/api/planner/ingredients",
                json!({ "recipe_ids": [recipe], "serving_size": ok }),
            )
            .await;
        assert_eq!(res.status, StatusCode::OK, "{ok}: {}", res.body);
    }
    let pdf = c
        .get(&format!(
            "/api/planner/pdf?recipe_ids={recipe}&serving_size=0&date=2026-04-02"
        ))
        .await;
    assert_eq!(pdf.status, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn dietary_notes_are_their_own_field(pool: PgPool) {
    // The form's "Additional Dietary Notes" box no longer shares chef_notes.
    let c = chef(&pool, "Notes Kitchen").await;
    let made = c
        .post(
            "/api/clients",
            json!({ "name": "Rae", "chef_notes": "Gate code is on file", "dietary_notes": "Low sodium" }),
        )
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    assert_eq!(made.body["dietary_notes"], "Low sodium");
    assert_eq!(made.body["chef_notes"], "Gate code is on file");
    let id = made.body["id"].as_i64().unwrap();
    let edited = c
        .put(
            &format!("/api/clients/{id}"),
            json!({ "dietary_notes": "No pork" }),
        )
        .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.body);
    let got = c.get(&format!("/api/clients/{id}")).await.body;
    assert_eq!(got["dietary_notes"], "No pork");
    assert_eq!(got["chef_notes"], "Gate code is on file");
}
