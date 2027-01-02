// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Intake (public + token), payments (manual, Stripe checkout against a fake
//! API, signed webhooks), the Claude routes against a fake Messages API,
//! email (outbox, Reply-To), recipe URL import guards, security headers and
//! serving the React build. No test talks to a real external service.

mod common;

use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get as get_route, post};
use axum::{Json, Router};
use chef_server::config::{Config, PaymentsMode};
use chef_server::db::MIGRATOR;
use common::{Chef, JWT_SECRET, app, app_with, get, post as post_req, put as put_req};
use serde_json::{Value, json};
use sqlx::PgPool;

/// Starts `router` on an ephemeral localhost port; returns its base URL.
async fn fake_server(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

async fn submit_intake(app: &Router, slug: &str) -> Value {
    let res = post_req(
        "/api/intake",
        json!({ "slug": slug, "name": " Lead ", "email": "lead@example.com", "terms_accepted": true,
                "allergens": ["Soy"], "kitchen_notes": "Gas stove", "notes_for_chef": "Hi" }),
    )
    .send(app)
    .await;
    assert_eq!(res.status, StatusCode::CREATED, "{}", res.body);
    res.body
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_public_token_and_chef_flows(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Intake Kitchen").await;
    let intake = submit_intake(&app, "intake-kitchen").await;
    assert_eq!(intake["name"], "Lead");
    assert_eq!(intake["status"], "submitted");
    // Questions the client skipped stay blank (no guessed answers).
    for key in [
        "household_type",
        "adults",
        "children",
        "preferred_serving_size",
        "spice_tolerance",
        "client_containers",
        "grocery_handling",
    ] {
        assert_eq!(intake[key], Value::Null, "{key}");
    }
    assert_eq!(intake["chef_slug"], "intake-kitchen");
    let id = intake["id"].as_i64().unwrap();
    let token = intake["edit_token"].as_str().unwrap();
    assert_eq!(intake["edit_url"], format!("/intake/{id}?token={token}"));
    // Answered ones are kept as given, a zero or a "no" included.
    let answered = post_req(
        "/api/intake",
        json!({ "slug": "intake-kitchen", "name": "Household", "terms_accepted": true,
                "household_type": "Small Family", "adults": 2, "children": 0,
                "preferred_serving_size": "6", "spice_tolerance": "Mild",
                "client_containers": 0, "grocery_handling": "Split" }),
    )
    .send(&app)
    .await;
    assert_eq!(answered.status, StatusCode::CREATED, "{}", answered.body);
    assert_eq!(answered.body["household_type"], "Small Family");
    assert_eq!(answered.body["adults"], 2);
    assert_eq!(answered.body["children"], 0);
    assert_eq!(answered.body["preferred_serving_size"], 6);
    assert_eq!(answered.body["spice_tolerance"], "Mild");
    assert_eq!(answered.body["client_containers"], 0);
    assert_eq!(answered.body["grocery_handling"], "Split");

    for (body, field) in [
        (
            json!({ "slug": "intake-kitchen", "terms_accepted": true }),
            "name",
        ),
        (
            json!({ "slug": "intake-kitchen", "name": "A" }),
            "terms_accepted",
        ),
        (
            json!({ "slug": "intake-kitchen", "name": "A", "terms_accepted": true, "email": "x" }),
            "email",
        ),
    ] {
        let r = post_req("/api/intake", body).send(&app).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST);
        assert_eq!(r.body["field"], field);
        assert!(r.body.get("code").is_none());
    }
    let gone = post_req(
        "/api/intake",
        json!({ "slug": "nobody", "name": "A", "terms_accepted": true }),
    )
    .send(&app)
    .await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND);

    // Token holder: read + client fields only.
    let read = get(format!("/api/intake/{id}?token={token}"))
        .send(&app)
        .await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.body["allergens"], json!(["Soy"]));
    let edit = put_req(
        format!("/api/intake/{id}?token={token}"),
        json!({ "phone": "555-0100", "status": "booked", "internal_notes": "x" }),
    )
    .send(&app)
    .await;
    assert_eq!(edit.body["phone"], "555-0100");
    assert_eq!(edit.body["status"], "submitted");
    assert_eq!(edit.body["internal_notes"], Value::Null);
    assert_eq!(
        get(format!("/api/intake/{id}")).send(&app).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get(format!("/api/intake/{id}?token=bad"))
            .send(&app)
            .await
            .status,
        StatusCode::FORBIDDEN
    );

    // Owning chef: no token needed, admin fields allowed.
    let chef_edit = c
        .put(
            &format!("/api/intake/{id}"),
            json!({ "status": "reviewed_by_chef" }),
        )
        .await;
    assert_eq!(chef_edit.body["status"], "reviewed_by_chef");
    assert_eq!(
        c.get("/api/intake?status=reviewed_by_chef")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let converted = c
        .post(&format!("/api/intake/{id}/convert"), json!({}))
        .await;
    assert_eq!(converted.status, StatusCode::CREATED);
    assert_eq!(converted.body["client"]["name"], "Lead");
    assert_eq!(converted.body["client"]["chef_notes"], "Hi\n\nGas stove");
    assert_eq!(converted.body["client"]["allergens"], json!(["Soy"]));
    // The booking form doesn't ask about the oven: left blank, not "yes".
    assert_eq!(converted.body["client"]["oven_available"], Value::Null);
    let again = c
        .post(&format!("/api/intake/{id}/convert"), json!({}))
        .await;
    assert_eq!(again.status, StatusCode::OK);
    assert_eq!(again.body["already_converted"], true);
    assert_eq!(again.body["client"]["id"], converted.body["client"]["id"]);
    assert_eq!(
        c.get(&format!("/api/intake/{id}")).await.body["status"],
        "booked"
    );

    assert_eq!(
        c.delete(&format!("/api/intake/{id}")).await.status,
        StatusCode::OK
    );
    assert_eq!(
        c.delete(&format!("/api/intake/{id}")).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_tokens_from_node_still_work(pool: PgPool) {
    let app = app(pool.clone());
    Chef::new(&pool, &app, "Legacy Kitchen").await;
    let intake = submit_intake(&app, "legacy-kitchen").await;
    let id = intake["id"].as_i64().unwrap();
    // A token minted the way utils/intakeToken.js does it, with the same secret.
    let now = chrono::Utc::now().timestamp();
    let token = chef_server::intake_token::make_token_at(
        "test-intake-secret",
        &id.to_string(),
        now - 86_400,
    );
    assert_eq!(
        get(format!("/api/intake/{id}?token={token}"))
            .send(&app)
            .await
            .status,
        StatusCode::OK
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn emails_go_to_the_outbox_with_the_chefs_reply_to(pool: PgPool) {
    let (app, state) = app_with(pool.clone(), common::test_config());
    let c = Chef::new(&pool, &app, "Mail Kitchen").await;
    c.put(
        "/api/settings",
        json!({ "email": "hello@mail-kitchen.example" }),
    )
    .await;
    submit_intake(&app, "mail-kitchen").await;
    // Intake emails are sent in the background.
    for _ in 0..50 {
        if state.outbox.messages().len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let mail = state.outbox.messages();
    let to_client = mail
        .iter()
        .find(|m| m.to == "lead@example.com")
        .expect("client mail");
    assert_eq!(
        to_client.reply_to.as_deref(),
        Some("hello@mail-kitchen.example")
    );
    assert!(to_client.subject.contains("Mail Kitchen"));
    assert!(to_client.html.contains("Hi Lead,"));
    let to_chef = mail
        .iter()
        .find(|m| m.to == "hello@mail-kitchen.example")
        .expect("chef notification");
    assert_eq!(to_chef.subject, "New client inquiry from Lead");

    // Meal plan PDF to a client
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "email": "jo@example.com" }),
        )
        .await;
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-03-15" }),
        )
        .await;
    // Bytes in the request are ignored: the server renders the attachment
    // (R1: otherwise any account could mail arbitrary files to any address).
    let sent = c
        .post(
            &format!("/api/sessions/{}/email-pdf", s.body["id"]),
            json!({ "pdf_base64": "data:application/pdf;base64,TVqQAAMAAAAEAAAA" }),
        )
        .await;
    assert_eq!(
        sent.body,
        json!({ "success": true, "sent_to": "jo@example.com", "delivery": "captured" })
    );
    let plan = state.outbox.messages().into_iter().last().unwrap();
    assert_eq!(plan.subject, "Your meal plan — Sunday, March 15");
    assert_eq!(plan.attachments[0].0, "meal-plan-2026-03-15.pdf");
    assert!(plan.attachments[0].1.starts_with(b"%PDF-"));
    assert!(plan.attachments[0].1.len() > 1000, "a rendered meal plan");
    assert_eq!(plan.reply_to.as_deref(), Some("hello@mail-kitchen.example"));
    assert!(
        c.get(&format!("/api/sessions/{}", s.body["id"])).await.body["pdf_emailed_at"].is_string()
    );

    // Step past the repeat-send window (email::RESEND_WINDOW_SECS).
    sqlx::query("UPDATE sessions SET pdf_emailed_at = NULL WHERE id = $1")
        .bind(s.body["id"].as_i64())
        .execute(&pool)
        .await
        .unwrap();
    let no_body = c
        .post(
            &format!("/api/sessions/{}/email-pdf", s.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(no_body.status, StatusCode::OK, "{}", no_body.body);

    // Invoice email advances draft → sent
    let inv = c
        .post(
            &format!("/api/invoices/from-client/{}", client.body["id"]),
            json!({}),
        )
        .await;
    let emailed = c
        .post(
            &format!("/api/invoices/{}/email", inv.body["id"]),
            json!({ "pdf_base64": "TVqQAAMAAAAEAAAA" }),
        )
        .await;
    assert_eq!(emailed.status, StatusCode::OK, "{}", emailed.body);
    let invoice_mail = state.outbox.messages().into_iter().last().unwrap();
    assert!(invoice_mail.attachments[0].1.starts_with(b"%PDF-"));
    assert!(
        invoice_mail
            .subject
            .starts_with("Your invoice from Mail Kitchen — INV-")
    );
    assert_eq!(
        c.get(&format!("/api/invoices/{}", inv.body["id"]))
            .await
            .body["status"],
        "sent"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn client_emails_are_rate_limited_per_account(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Busy Kitchen").await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "email": "jo@example.com" }),
        )
        .await;
    let inv = c
        .post(
            &format!("/api/invoices/from-client/{}", client.body["id"]),
            json!({}),
        )
        .await;
    let url = format!("/api/invoices/{}/email", inv.body["id"]);
    for _ in 0..30 {
        assert_eq!(c.post(&url, json!({})).await.status, StatusCode::OK);
        // Step past the repeat-send window (email::RESEND_WINDOW_SECS).
        sqlx::query("UPDATE invoices SET emailed_at = NULL WHERE id = $1")
            .bind(inv.body["id"].as_i64())
            .execute(&pool)
            .await
            .unwrap();
    }
    let limited = c.post(&url, json!({})).await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.body["code"], "RATE_LIMITED");

    // Another account has its own budget.
    let other = Chef::new(&pool, &app, "Quiet Kitchen").await;
    let client = other
        .post(
            "/api/clients",
            json!({ "name": "Al", "email": "al@example.com" }),
        )
        .await;
    let inv = other
        .post(
            &format!("/api/invoices/from-client/{}", client.body["id"]),
            json!({}),
        )
        .await;
    let ok = other
        .post(
            &format!("/api/invoices/{}/email", inv.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(ok.status, StatusCode::OK);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_rate_limited_confirmation_resend_leaves_no_send_claim(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Booked Kitchen").await;
    let id = submit_intake(&app, "booked-kitchen").await["id"]
        .as_i64()
        .unwrap();
    let url = format!("/api/intake/{id}/resend-confirmation");
    // The submit sends its own confirmation in the background, after the
    // response. Let it finish first: if it lands mid-loop it sets
    // confirmation_emailed_at again and a resend is refused as just sent.
    for _ in 0..100 {
        let done: bool = sqlx::query_scalar(
            "SELECT confirmation_emailed_at IS NOT NULL OR confirmation_email_failed_at IS NOT NULL
               FROM client_intakes WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if done {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let step_past_repeat_window = || async {
        sqlx::query("UPDATE client_intakes SET confirmation_emailed_at = NULL WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    };
    for _ in 0..30 {
        step_past_repeat_window().await;
        let ok = c.post(&url, json!({})).await;
        assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
    }
    step_past_repeat_window().await;
    let limited = c.post(&url, json!({})).await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.body["code"], "RATE_LIMITED");

    // Refused before claiming: nothing is left "being sent".
    let claimed: bool = sqlx::query_scalar(
        "SELECT confirmation_sending_until IS NOT NULL FROM client_intakes WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!claimed, "a refused resend left its send claim behind");

    // Once the budget frees up, the chef's retry is sent, not refused with
    // 409 EMAIL_IN_PROGRESS for a send that never happened.
    sqlx::query("DELETE FROM rate_limit_hits")
        .execute(&pool)
        .await
        .unwrap();
    let retry = c.post(&url, json!({})).await;
    assert_eq!(retry.status, StatusCode::OK, "{}", retry.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_submissions_are_rate_limited_per_ip(pool: PgPool) {
    let app = app(pool.clone());
    Chef::new(&pool, &app, "Popular Kitchen").await;
    let body = json!({ "slug": "popular-kitchen", "name": "Lead", "terms_accepted": true });
    for _ in 0..20 {
        let res = post_req("/api/intake", body.clone())
            .ip("203.0.113.9")
            .send(&app)
            .await;
        assert_eq!(res.status, StatusCode::CREATED);
    }
    let limited = post_req("/api/intake", body.clone())
        .ip("203.0.113.9")
        .send(&app)
        .await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.body["code"], "RATE_LIMITED");
    let other_ip = post_req("/api/intake", body)
        .ip("203.0.113.10")
        .send(&app)
        .await;
    assert_eq!(other_ip.status, StatusCode::CREATED);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn day_before_reminders_are_opt_in_timezone_aware_and_sent_once(pool: PgPool) {
    use chef_server::reminders::{RunStats, run_once};
    let (app, state) = app_with(pool.clone(), Config::for_tests(JWT_SECRET));
    let c = Chef::new(&pool, &app, "Reminder Kitchen").await;
    let at = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().to_utc();
    let sent = |n| RunStats { sent: n, failed: 0 };

    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Rae", "email": "rae@example.com", "address": "1 Elm St",
                    "parking_notes": "Driveway on the left", "allergens": ["Peanuts"] }),
        )
        .await;
    let recipe = c
        .post("/api/recipes", json!({ "name": "Lentil Soup" }))
        .await;
    // 10:00 in Chicago on Nov 3 (CST, UTC-6) is 16:00 UTC.
    let session = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-03",
                    "session_time": "10:00", "recipe_ids": [recipe.body["id"]] }),
        )
        .await;
    let sid = session.body["id"].as_i64().unwrap();

    // Off by default: nothing goes out.
    assert_eq!(
        run_once(&state, at("2026-11-02T16:30:00Z")).await.unwrap(),
        sent(0)
    );

    let bad = c
        .put("/api/settings", json!({ "timezone": "Mars/Olympus" }))
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    let on = c
        .put(
            "/api/settings",
            json!({ "remind_client": true, "remind_chef": 1,
                    "timezone": "America/Chicago", "email": "hello@reminder.example" }),
        )
        .await;
    assert_eq!(on.status, StatusCode::OK, "{}", on.body);
    assert_eq!(on.body["remind_client"], 1);
    assert_eq!(on.body["remind_chef"], 1);
    assert_eq!(on.body["timezone"], "America/Chicago");

    // 25h before the Chicago start: not yet (it would be, read as UTC).
    assert_eq!(
        run_once(&state, at("2026-11-02T15:00:00Z")).await.unwrap(),
        sent(0)
    );
    // 23.5h before: both reminders, once.
    let before = state.outbox.messages().len();
    assert_eq!(
        run_once(&state, at("2026-11-02T16:30:00Z")).await.unwrap(),
        sent(2)
    );
    assert_eq!(
        run_once(&state, at("2026-11-02T16:35:00Z")).await.unwrap(),
        sent(0)
    );
    let mail = state.outbox.messages()[before..].to_vec();
    let to_client = mail.iter().find(|m| m.to == "rae@example.com").unwrap();
    assert_eq!(
        to_client.subject,
        "Reminder: your meal prep session Tuesday, November 3 at 10:00 AM"
    );
    assert_eq!(
        to_client.reply_to.as_deref(),
        Some("hello@reminder.example")
    );
    assert!(to_client.html.contains("Lentil Soup"));
    let to_chef = mail
        .iter()
        .find(|m| m.to == "hello@reminder.example")
        .unwrap();
    assert!(to_chef.subject.starts_with("Coming up: Rae"));
    assert!(to_chef.html.contains("Peanuts"));
    assert!(to_chef.html.contains("Driveway on the left"));
    assert!(to_chef.text.contains(&format!("/sessions/{sid}")));
    let detail = c.get(&format!("/api/sessions/{sid}")).await.body;
    assert!(detail["client_reminder_sent_at"].is_string());
    assert!(detail["chef_reminder_sent_at"].is_string());

    // Re-saving the same time keeps the markers; moving it resends.
    c.put(
        &format!("/api/sessions/{sid}"),
        json!({ "session_time": "10:00" }),
    )
    .await;
    assert!(
        c.get(&format!("/api/sessions/{sid}")).await.body["client_reminder_sent_at"].is_string()
    );
    c.put(
        &format!("/api/sessions/{sid}"),
        json!({ "session_time": "11:00" }),
    )
    .await;
    assert!(c.get(&format!("/api/sessions/{sid}")).await.body["client_reminder_sent_at"].is_null());
    assert_eq!(
        run_once(&state, at("2026-11-02T17:30:00Z")).await.unwrap(),
        sent(2)
    );

    // Cancelled sessions and clients without email.
    let quiet = c.post("/api/clients", json!({ "name": "No Email" })).await;
    let cancelled = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-04",
                    "session_time": "09:00", "status": "Pending" }),
        )
        .await;
    c.put(
        &format!("/api/sessions/{}", cancelled.body["id"]),
        json!({ "status": "Cancelled" }),
    )
    .await;
    c.post(
        "/api/sessions",
        json!({ "client_id": quiet.body["id"], "session_date": "2026-11-04", "session_time": "09:00" }),
    )
    .await;
    // Only the chef's prep sheet for the client without an email.
    assert_eq!(
        run_once(&state, at("2026-11-03T16:00:00Z")).await.unwrap(),
        sent(1)
    );
    assert_eq!(
        state.outbox.messages().last().unwrap().to,
        "hello@reminder.example"
    );

    // Another account's opted-out sessions are untouched.
    let other = Chef::new(&pool, &app, "Quiet Kitchen").await;
    let oc = other
        .post(
            "/api/clients",
            json!({ "name": "Oz", "email": "oz@example.com" }),
        )
        .await;
    other
        .post(
            "/api/sessions",
            json!({ "client_id": oc.body["id"], "session_date": "2026-11-05", "session_time": "09:00" }),
        )
        .await;
    assert_eq!(
        run_once(&state, at("2026-11-04T12:00:00Z")).await.unwrap(),
        sent(0)
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_failed_reminder_is_released_for_the_next_run(pool: PgPool) {
    use chef_server::reminders::{RunStats, run_once};
    // SMTP pointed at a closed local port: every send fails fast.
    let config = Config {
        email_host: "127.0.0.1".into(),
        email_port: 9,
        email_user: "user".into(),
        email_pass: "pass".into(),
        email_from: "Platebook <noreply@example.com>".into(),
        ..Config::for_tests(JWT_SECRET)
    };
    let (app, state) = app_with(pool.clone(), config);
    let c = Chef::new(&pool, &app, "Flaky Kitchen").await;
    c.put("/api/settings", json!({ "remind_client": true }))
        .await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Flo", "email": "flo@example.com" }),
        )
        .await;
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-03", "session_time": "10:00" }),
        )
        .await;
    let now = chrono::DateTime::parse_from_rfc3339("2026-11-02T12:00:00Z")
        .unwrap()
        .to_utc();
    assert_eq!(
        run_once(&state, now).await.unwrap(),
        RunStats { sent: 0, failed: 1 }
    );
    // Rolled back, so the next run tries again.
    assert!(
        c.get(&format!("/api/sessions/{}", s.body["id"])).await.body["client_reminder_sent_at"]
            .is_null()
    );
    assert_eq!(
        run_once(&state, now).await.unwrap(),
        RunStats { sent: 0, failed: 1 }
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_reminder_locked_elsewhere_is_skipped_then_sent(pool: PgPool) {
    use chef_server::reminders::{RunStats, run_once};
    let (app, state) = app_with(pool.clone(), Config::for_tests(JWT_SECRET));
    let c = Chef::new(&pool, &app, "Busy Kitchen").await;
    c.put("/api/settings", json!({ "remind_client": true }))
        .await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Lu", "email": "lu@example.com" }),
        )
        .await;
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-03", "session_time": "10:00" }),
        )
        .await;
    let now = chrono::DateTime::parse_from_rfc3339("2026-11-02T12:00:00Z")
        .unwrap()
        .to_utc();

    // Another instance (or a chef's edit) holds the row: skipped, not waited on.
    let mut other = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE")
        .bind(s.body["id"].as_i64().unwrap())
        .execute(&mut *other)
        .await
        .unwrap();
    assert_eq!(
        run_once(&state, now).await.unwrap(),
        RunStats { sent: 0, failed: 0 }
    );
    other.rollback().await.unwrap();
    assert_eq!(
        run_once(&state, now).await.unwrap(),
        RunStats { sent: 1, failed: 0 }
    );

    // Cancelled before its turn: never sent.
    let later = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-11-03", "session_time": "11:00" }),
        )
        .await;
    c.put(
        &format!("/api/sessions/{}", later.body["id"]),
        json!({ "status": "Cancelled" }),
    )
    .await;
    assert_eq!(
        run_once(&state, now).await.unwrap(),
        RunStats { sent: 0, failed: 0 }
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn manual_payment_actions_update_and_audit(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Pay Kitchen").await;
    let id = submit_intake(&app, "pay-kitchen").await["id"]
        .as_i64()
        .unwrap();

    let mode = c.get("/api/payments/mode").await.body;
    assert_eq!(mode["mode"], "manual");
    assert_eq!(mode["online_enabled"], false);
    let keys: Vec<&String> = mode["statuses"].as_object().unwrap().keys().collect();
    assert_eq!(keys[0], "not_requested", "status order is preserved");
    assert_eq!(
        mode["actions"]["mark_paid_offline"]["intake_status"],
        "deposit_paid"
    );

    let paid = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "mark_paid_offline", "amount": "75", "notes": " cash " }),
        )
        .await;
    assert_eq!(paid.status, StatusCode::OK, "{}", paid.body);
    assert_eq!(paid.body["payment_status"], "paid_offline");
    assert_eq!(paid.body["status"], "deposit_paid");
    assert_eq!(paid.body["payment_notes"], "cash");
    assert_eq!(paid.body["booking_fee_amount"], 75.0);
    assert!(paid.body["booking_fee_paid_at"].is_string());

    let status = c.get(&format!("/api/payments/status/{id}")).await.body;
    assert_eq!(status["mode"], "manual");
    assert_eq!(status["payment_status"], "paid_offline");

    let reset = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "reset" }),
        )
        .await;
    assert_eq!(reset.body["booking_fee_paid_at"], Value::Null);

    let bad = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "nope" }),
        )
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    assert_eq!(bad.body["code"], "INVALID_ACTION");
    assert_eq!(bad.body["valid_actions"].as_array().unwrap().len(), 6);
    let neg = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "waive", "amount": -1 }),
        )
        .await;
    assert_eq!(neg.status, StatusCode::BAD_REQUEST);

    let events: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM payment_events WHERE intake_id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(events, 2, "one audit row per successful action");

    let disabled = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(disabled.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(disabled.body["code"], "PAYMENTS_DISABLED");
    let webhook = post_req("/api/payments/webhook", json!({}))
        .send(&app)
        .await;
    assert_eq!(webhook.body["received"], true);
}

const WHSEC: &str = "whsec_test";

fn stripe_config(api_base: &str) -> Config {
    Config {
        payments_mode: PaymentsMode::Stripe,
        stripe_secret_key: Some("sk_test_123".into()),
        stripe_webhook_secret: Some(WHSEC.into()),
        stripe_api_base: api_base.into(),
        ..Config::for_tests(JWT_SECRET)
    }
}

async fn send_webhook(app: &Router, body: &Value, secret: &str) -> common::TestResponse {
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let raw = serde_json::to_vec(body).unwrap();
    let t = chrono::Utc::now().timestamp();
    let sig = chef_server::stripe::sign(secret, t, &raw);
    let res = app
        .clone()
        .oneshot(
            axum::http::Request::post("/api/payments/webhook")
                .header("content-type", "application/json")
                .header("stripe-signature", format!("t={t},v1={sig}"))
                .body(Body::from(raw))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    common::TestResponse {
        status,
        headers,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        text: String::from_utf8_lossy(&bytes).into_owned(),
        bytes: bytes.to_vec(),
    }
}

/// A fake Stripe API: records each checkout created (auth header, form
/// body), answers a retrieve with `status`, and records expired session ids.
struct FakeStripe {
    url: String,
    created: Arc<Mutex<Vec<(String, String)>>>,
    expired: Arc<Mutex<Vec<String>>>,
    status: Arc<Mutex<String>>,
}

async fn fake_stripe() -> FakeStripe {
    let created: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let expired: Arc<Mutex<Vec<String>>> = Arc::default();
    let status = Arc::new(Mutex::new("open".to_string()));
    let (log, gone, st) = (created.clone(), expired.clone(), status.clone());
    let url = fake_server(
        Router::new()
            .route(
                "/v1/checkout/sessions",
                post(move |headers: HeaderMap, body: Bytes| {
                    let log = log.clone();
                    async move {
                        let mut log = log.lock().unwrap();
                        log.push((
                            headers["authorization"].to_str().unwrap().to_string(),
                            String::from_utf8(body.to_vec()).unwrap(),
                        ));
                        let id = format!("cs_test_{}", log.len());
                        Json(json!({ "id": id, "url": format!("https://checkout.stripe.test/{id}") }))
                    }
                }),
            )
            .route(
                "/v1/checkout/sessions/{id}",
                get_route(move |axum::extract::Path(id): axum::extract::Path<String>| {
                    let st = st.clone();
                    async move { Json(json!({ "id": id, "status": *st.lock().unwrap() })) }
                }),
            )
            .route(
                "/v1/checkout/sessions/{id}/expire",
                post(move |axum::extract::Path(id): axum::extract::Path<String>| {
                    let gone = gone.clone();
                    async move {
                        gone.lock().unwrap().push(id.clone());
                        Json(json!({ "id": id, "status": "expired" }))
                    }
                }),
            ),
    )
    .await;
    FakeStripe {
        url,
        created,
        expired,
        status,
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn stripe_checkout_and_signed_webhooks(pool: PgPool) {
    let fake = fake_stripe().await;
    let (seen, stripe) = (fake.created.clone(), fake.url.clone());
    let (app, _) = app_with(pool.clone(), stripe_config(&stripe));
    let c = Chef::new(&pool, &app, "Stripe Kitchen").await;
    c.put("/api/settings", json!({ "deposit_cents": 6000 }))
        .await;
    let id = submit_intake(&app, "stripe-kitchen").await["id"]
        .as_i64()
        .unwrap();

    let checkout = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(checkout.status, StatusCode::OK, "{}", checkout.body);
    assert_eq!(
        checkout.body["checkout_url"],
        "https://checkout.stripe.test/cs_test_1"
    );
    let (auth, form) = seen.lock().unwrap()[0].clone();
    assert_eq!(auth, "Bearer sk_test_123");
    assert!(form.contains("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=6000"));
    assert!(form.contains(&format!("metadata%5Bintake_id%5D={id}")));
    // R4: refunds and failures arrive as PaymentIntent/Charge events, which
    // only carry the PaymentIntent's metadata.
    assert!(form.contains(&format!(
        "payment_intent_data%5Bmetadata%5D%5Bintake_id%5D={id}"
    )));
    assert!(form.contains("customer_email=lead%40example.com"));
    let pending = c.get(&format!("/api/payments/status/{id}")).await.body;
    assert_eq!(pending["payment_status"], "payment_pending");
    assert_eq!(pending["booking_fee_amount"], 60.0);
    // Stripe sends the client back to their own booking page, with its
    // edit token, and says how it went.
    assert!(
        form.contains(&format!(
            "success_url=http%3A%2F%2Flocalhost%3A5174%2Fintake%2F{id}%3Ftoken%3D"
        )),
        "{form}"
    );
    assert!(form.contains("%26paid%3D1"), "{form}");
    assert!(form.contains("%26cancelled%3D1"), "{form}");
    // A second checkout (the client came back later) expires the open one
    // first, so only the newest can be paid.
    let twice = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(twice.status, StatusCode::OK, "{}", twice.body);
    assert_eq!(twice.body["session_id"], "cs_test_2");
    assert_eq!(*fake.expired.lock().unwrap(), ["cs_test_1"]);

    let event = json!({
        "id": "evt_1", "type": "checkout.session.completed",
        "data": { "object": { "payment_intent": "pi_1", "amount_total": 6000,
                              "payment_status": "paid", "metadata": { "intake_id": id.to_string() } } }
    });
    let forged = send_webhook(&app, &event, "whsec_wrong").await;
    assert_eq!(forged.status, StatusCode::BAD_REQUEST);
    assert!(forged.text.starts_with("Webhook Error: "));
    assert_eq!(
        c.get(&format!("/api/payments/status/{id}")).await.body["payment_status"],
        "payment_pending"
    );

    // The chef deleted the inquiry before the client paid: the payment
    // restores it, so the money doesn't land on a hidden intake.
    assert_eq!(
        c.delete(&format!("/api/intake/{id}")).await.status,
        StatusCode::OK
    );
    let ok = send_webhook(&app, &event, WHSEC).await;
    assert_eq!(ok.body, json!({ "received": true }));
    let paid = c.get(&format!("/api/payments/status/{id}")).await.body;
    assert_eq!(paid["payment_status"], "paid");
    assert_eq!(paid["status"], "deposit_paid");
    assert!(c.get(&format!("/api/intake/{id}")).await.body["deleted_at"].is_null());
    let replay = send_webhook(&app, &event, WHSEC).await;
    assert_eq!(
        replay.body,
        json!({ "received": true, "skipped": "already processed" })
    );
    // A refund names the intake through the PaymentIntent metadata.
    let refund = json!({
        "id": "evt_2", "type": "charge.refunded",
        "data": { "object": { "status": "succeeded", "metadata": { "intake_id": id.to_string() } } }
    });
    assert_eq!(
        send_webhook(&app, &refund, WHSEC).await.body,
        json!({ "received": true })
    );
    assert_eq!(
        c.get(&format!("/api/payments/status/{id}")).await.body["payment_status"],
        "refunded"
    );
    let timeline = c.get(&format!("/api/intake/{id}/payments")).await.body;
    let labels: Vec<&str> = timeline
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels, ["Paid online", "Refunded"], "{timeline}");
    assert_eq!(timeline[0]["amount"], 60.0);

    let (account, amount): (i64, rust_decimal::Decimal) = sqlx::query_as(
        "SELECT account_id, amount FROM payment_events WHERE stripe_event_id = 'evt_1'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(account, c.id);
    assert_eq!(amount, rust_decimal::Decimal::new(6000, 2));

    let no_deposit = c.put("/api/settings", json!({ "deposit_cents": 0 })).await;
    assert_eq!(no_deposit.status, StatusCode::OK);
    let other = submit_intake(&app, "stripe-kitchen").await["id"]
        .as_i64()
        .unwrap();
    let refused = c
        .post("/api/payments/checkout", json!({ "intake_id": other }))
        .await;
    assert_eq!(refused.body["code"], "NO_DEPOSIT");
}

/// A deposit can't be paid twice or quietly undone: after a declined card the
/// next checkout closes the earlier one, a late "payment failed" event doesn't
/// reset a paid deposit, and settling it by hand closes the open checkout.
#[sqlx::test(migrator = "MIGRATOR")]
async fn deposits_are_never_payable_twice_or_unpaid_by_a_late_event(pool: PgPool) {
    let fake = fake_stripe().await;
    let (app, _) = app_with(pool.clone(), stripe_config(&fake.url));
    let c = Chef::new(&pool, &app, "Once Kitchen").await;
    c.put("/api/settings", json!({ "deposit_cents": 5000 }))
        .await;
    let id = submit_intake(&app, "once-kitchen").await["id"]
        .as_i64()
        .unwrap();
    let path = format!("/api/payments/status/{id}");

    // Declined card: Stripe keeps cs_test_1 open, the intake reads "failed".
    let first = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(first.body["session_id"], "cs_test_1");
    let declined = json!({
        "id": "evt_f1", "type": "payment_intent.payment_failed",
        "data": { "object": { "metadata": { "intake_id": id.to_string() } } }
    });
    send_webhook(&app, &declined, WHSEC).await;
    assert_eq!(c.get(&path).await.body["payment_status"], "failed");
    // A new checkout closes the one still open, so only one can be paid.
    let second = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(second.body["session_id"], "cs_test_2");
    assert_eq!(*fake.expired.lock().unwrap(), ["cs_test_1"]);

    // Paid; then a failure event arrives late (or is retried): still paid.
    let paid = json!({
        "id": "evt_p1", "type": "checkout.session.completed",
        "data": { "object": { "payment_intent": "pi_1", "amount_total": 5000,
                              "metadata": { "intake_id": id.to_string() } } }
    });
    send_webhook(&app, &paid, WHSEC).await;
    let late = json!({
        "id": "evt_f2", "type": "payment_intent.payment_failed",
        "data": { "object": { "metadata": { "intake_id": id.to_string() } } }
    });
    assert_eq!(
        send_webhook(&app, &late, WHSEC).await.status,
        StatusCode::OK
    );
    let row = c.get(&path).await.body;
    assert_eq!(row["payment_status"], "paid");
    assert_eq!(row["status"], "deposit_paid");

    // Waiving while the client's checkout is open closes it first.
    let other = submit_intake(&app, "once-kitchen").await["id"]
        .as_i64()
        .unwrap();
    let open = c
        .post("/api/payments/checkout", json!({ "intake_id": other }))
        .await;
    let open_id = open.body["session_id"].as_str().unwrap().to_string();
    let waived = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": other, "action": "waive" }),
        )
        .await;
    assert_eq!(waived.status, StatusCode::OK, "{}", waived.body);
    assert_eq!(waived.body["payment_status"], "waived");
    assert!(
        waived.body["stripe_session_id"].is_null(),
        "{}",
        waived.body
    );
    assert_eq!(fake.expired.lock().unwrap().last(), Some(&open_id));

    // If the client already paid that checkout, settling it by hand is refused
    // instead of hiding the payment.
    let third = submit_intake(&app, "once-kitchen").await["id"]
        .as_i64()
        .unwrap();
    c.post("/api/payments/checkout", json!({ "intake_id": third }))
        .await;
    *fake.status.lock().unwrap() = "complete".into();
    let refused = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": third, "action": "mark_paid_offline" }),
        )
        .await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(refused.body["code"], "ALREADY_PAID");

    // Once the webhook has recorded that payment, its complete checkout is
    // no longer news: the chef can still reset the deposit.
    let paid_third = json!({
        "id": "evt_p3", "type": "checkout.session.completed",
        "data": { "object": { "payment_intent": "pi_3", "amount_total": 5000,
                              "metadata": { "intake_id": third.to_string() } } }
    });
    send_webhook(&app, &paid_third, WHSEC).await;
    let reset = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": third, "action": "reset" }),
        )
        .await;
    assert_eq!(reset.status, StatusCode::OK, "{}", reset.body);
    assert_eq!(reset.body["payment_status"], "not_requested");

    // A refunded deposit can be asked for again.
    let refund = json!({
        "id": "evt_r1", "type": "charge.refunded",
        "data": { "object": { "status": "succeeded", "metadata": { "intake_id": id.to_string() } } }
    });
    send_webhook(&app, &refund, WHSEC).await;
    assert_eq!(c.get(&path).await.body["payment_status"], "refunded");
    let again = c
        .post("/api/payments/checkout", json!({ "intake_id": id }))
        .await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    assert_eq!(c.get(&path).await.body["payment_status"], "payment_pending");

    // A refund only undoes a deposit paid through Stripe: one settled by hand
    // stays settled.
    let stray = json!({
        "id": "evt_r2", "type": "charge.refunded",
        "data": { "object": { "status": "succeeded", "metadata": { "intake_id": other.to_string() } } }
    });
    send_webhook(&app, &stray, WHSEC).await;
    let other_path = format!("/api/payments/status/{other}");
    assert_eq!(c.get(&other_path).await.body["payment_status"], "waived");
}

fn ai_config(api_base: &str) -> Config {
    Config {
        anthropic_api_key: Some("sk-ant-test".into()),
        anthropic_api_base: api_base.into(),
        ..Config::for_tests(JWT_SECRET)
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn ai_routes_call_the_messages_api(pool: PgPool) {
    let captured: Arc<Mutex<Vec<Value>>> = Arc::default();
    let log = captured.clone();
    let recipe_ids: Arc<Mutex<Vec<i64>>> = Arc::default();
    let ids = recipe_ids.clone();
    let claude = fake_server(Router::new().route(
        "/v1/messages",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let log = log.clone();
            let ids = ids.clone();
            async move {
                assert_eq!(headers["x-api-key"], "sk-ant-test");
                assert_eq!(headers["anthropic-version"], "2023-06-01");
                log.lock().unwrap().push(body.clone());
                let text = if body["max_tokens"] == 10 {
                    "pong".to_string()
                } else if body["max_tokens"] == 4096 {
                    json!({ "name": "Toast", "ingredients": [{ "name": "bread" }] }).to_string()
                } else {
                    let mut suggested: Vec<Value> =
                        ids.lock().unwrap().iter().map(|i| json!(i)).collect();
                    suggested.push(json!(999_999));
                    suggested.push(json!("1"));
                    json!({ "suggested_recipe_ids": suggested, "reasoning": "overlap" }).to_string()
                };
                // A leading thinking block must not hide the text block.
                Json(json!({ "content": [
                    { "type": "thinking", "thinking": "" },
                    { "type": "text", "text": text },
                ] }))
            }
        }),
    ))
    .await;
    let (app, _) = app_with(pool.clone(), ai_config(&claude));
    let c = Chef::new(&pool, &app, "AI Kitchen").await;
    c.put("/api/settings", json!({ "location": "Austin" }))
        .await;
    // No settings of its own: the account runs on the server's key.
    let status = c.get("/api/ai/status").await.body;
    assert_eq!(status["configured"], true);
    assert_eq!(status["source"], "server");
    assert_eq!(status["server_key"], true);
    assert_eq!(status["provider"], Value::Null);
    assert_eq!(status["providers"].as_array().unwrap().len(), 7);
    assert_eq!(c.get("/api/settings").await.body["ai_configured"], true);

    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "allergens": ["Peanuts"], "household_type": "Family" }),
        )
        .await;
    let recipe = c.post("/api/recipes", json!({ "name": "Stew" })).await;
    recipe_ids
        .lock()
        .unwrap()
        .push(recipe.body["id"].as_i64().unwrap());
    let menu = c
        .post(
            "/api/ai/suggest-menu",
            json!({ "client_id": client.body["id"], "dish_count": 2 }),
        )
        .await;
    assert_eq!(menu.status, StatusCode::OK, "{}", menu.body);
    assert_eq!(
        menu.body["suggested_recipe_ids"],
        json!([recipe.body["id"]])
    );
    assert_eq!(menu.body["reasoning"], "overlap");
    let req = captured.lock().unwrap().last().unwrap().clone();
    assert_eq!(req["model"], "claude-sonnet-5-5");
    assert_eq!(req["thinking"], json!({ "type": "between_tools" }));
    assert!(req["system"].as_str().unwrap().contains("AI Kitchen"));
    assert!(req["system"].as_str().unwrap().contains(" in Austin"));
    let user = req["messages"][0]["content"].as_str().unwrap();
    assert!(user.contains("Allergens to EXCLUDE completely: Peanuts."));
    assert!(user.contains("Suggest 2 dishes"));
    assert!(user.contains("Session window: 3 hours."));

    let parsed = c
        .post(
            "/api/recipes/import/text",
            json!({ "raw_text": "Toast: toast some bread, then butter it." }),
        )
        .await;
    assert_eq!(parsed.status, StatusCode::OK, "{}", parsed.body);
    assert_eq!(parsed.body["parsed"]["name"], "Toast");
    assert_eq!(parsed.body["confidence"], 100 - 30 - 15 - 10);
    assert_eq!(parsed.body["confidence_level"], "low");

    let ping = c.post("/api/ai/test", json!({})).await;
    assert_eq!(ping.body, json!({ "configured": true, "working": true }));
    let ping_req = captured.lock().unwrap().last().unwrap().clone();
    assert_eq!(ping_req["model"], "claude-haiku-5-5");
    assert_eq!(ping_req["thinking"], json!({ "type": "disabled" }));

    let missing = c
        .post("/api/ai/suggest-menu", json!({ "client_id": 999_999 }))
        .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn ai_and_import_guards_without_a_key(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "No Key Kitchen").await;
    let r = c
        .post("/api/ai/suggest-menu", json!({ "client_id": 1 }))
        .await;
    assert_eq!(r.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(r.body["code"], "API_KEY_MISSING");
    let t = c.post("/api/ai/test", json!({})).await;
    assert_eq!(t.body["configured"], false);
    let short = c
        .post(
            "/api/recipes/import/text",
            json!({ "raw_text": "too short" }),
        )
        .await;
    assert_eq!(short.status, StatusCode::BAD_REQUEST);
    let long = c
        .post(
            "/api/recipes/import/text",
            json!({ "raw_text": "x".repeat(50_001) }),
        )
        .await;
    assert_eq!(
        long.body["error"],
        "Text too long — please trim to under 50 KB"
    );

    for url in [
        "ftp://example.com",
        "",
        "http://127.0.0.1:1/",
        "http://169.254.169.254/latest",
        "http://[::1]/",
    ] {
        let r = c
            .post("/api/recipes/import/url", json!({ "url": url }))
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{url}");
    }
    // 20 imports per 15 minutes per account (counting the requests above)
    let mut last = StatusCode::OK;
    for _ in 0..20 {
        last = c
            .post(
                "/api/recipes/import/url",
                json!({ "url": "http://localhost/" }),
            )
            .await
            .status;
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
    // ...and another account has its own budget
    let other = Chef::new(&pool, &app, "Other Kitchen").await;
    let r = other
        .post(
            "/api/recipes/import/url",
            json!({ "url": "http://localhost/" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
}

type Seen = Arc<Mutex<Vec<(String, Value)>>>;

/// A fake OpenAI-style Chat Completions API: records each request's
/// `Authorization` header and body, and answers with `reply` inside a
/// Markdown code fence, as models other than Claude often do. Returns the
/// base URL (`…/v1`).
async fn fake_chat(reply: Value) -> (String, Seen) {
    let seen: Seen = Arc::default();
    let log = seen.clone();
    let url = fake_server(Router::new().route(
        "/v1/chat/completions",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let log = log.clone();
            let reply = reply.clone();
            async move {
                let auth = headers
                    .get("authorization")
                    .map(|v| v.to_str().unwrap().to_string())
                    .unwrap_or_default();
                log.lock().unwrap().push((auth, body));
                Json(json!({ "choices": [{ "message": {
                    "role": "assistant",
                    "content": format!("```json\n{reply}\n```"),
                } }] }))
            }
        }),
    ))
    .await;
    (format!("{url}/v1"), seen)
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn each_account_uses_its_own_ai_provider_and_key(pool: PgPool) {
    let (chat, seen) =
        fake_chat(json!({ "name": "Toast", "ingredients": [{ "name": "bread" }] })).await;
    // The server key points nowhere: a request that fell back to it would fail.
    let config = Config {
        ai_allow_private_urls: true,
        ..ai_config("http://127.0.0.1:9")
    };
    let (app, _) = app_with(pool.clone(), config);
    let a = Chef::new(&pool, &app, "Own AI Kitchen").await;
    let b = Chef::new(&pool, &app, "Server AI Kitchen").await;

    let saved = a
        .put(
            "/api/ai/settings",
            json!({ "provider": "custom", "base_url": format!("{chat}/"),
                    "model": "llama-test", "api_key": " sk-own-1234 " }),
        )
        .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert_eq!(saved.body["configured"], true);
    assert_eq!(saved.body["source"], "account");
    assert_eq!(saved.body["provider"], "custom");
    assert_eq!(saved.body["model"], "llama-test");
    assert_eq!(saved.body["base_url"], chat);
    assert_eq!(saved.body["key_hint"], "1234");
    assert!(!saved.body.to_string().contains("sk-own"));
    // Stored encrypted, never as the plain key.
    let stored: String =
        sqlx::query_scalar("SELECT ai_api_key_enc FROM settings WHERE account_id = $1")
            .bind(a.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(stored.starts_with("v1:") && !stored.contains("sk-own"));
    assert_eq!(a.get("/api/settings").await.body["ai_configured"], true);
    let export = a.get("/api/settings/export").await.body.to_string();
    assert!(!export.contains("sk-own") && !export.contains(&stored));

    let parsed = a
        .post(
            "/api/recipes/import/text",
            json!({ "raw_text": "Toast: toast some bread, then butter it." }),
        )
        .await;
    assert_eq!(parsed.status, StatusCode::OK, "{}", parsed.body);
    assert_eq!(parsed.body["parsed"]["name"], "Toast");
    let (auth, req) = seen.lock().unwrap().last().unwrap().clone();
    assert_eq!(auth, "Bearer sk-own-1234");
    assert_eq!(req["model"], "llama-test");
    assert_eq!(req["max_tokens"], 4096);
    assert_eq!(req["messages"][0]["role"], "system");
    assert_eq!(req["messages"][1]["role"], "user");

    let ping = a.post("/api/ai/test", json!({})).await;
    assert_eq!(ping.body, json!({ "configured": true, "working": true }));
    let (_, ping_req) = seen.lock().unwrap().last().unwrap().clone();
    assert_eq!(ping_req["max_tokens"], 10);
    assert_eq!(ping_req["model"], "llama-test");

    // B sees none of A's settings and stays on the server's key.
    let other = b.get("/api/ai/status").await.body;
    assert_eq!(other["source"], "server");
    assert_eq!(other["provider"], Value::Null);
    assert_eq!(other["key_hint"], Value::Null);
    assert_eq!(seen.lock().unwrap().len(), 2);

    // Same provider without a key keeps the saved one...
    let kept = a
        .put(
            "/api/ai/settings",
            json!({ "provider": "custom", "base_url": chat, "model": "llama-2" }),
        )
        .await;
    assert_eq!(kept.body["key_hint"], "1234");
    assert_eq!(kept.body["model"], "llama-2");
    // ...but a new provider needs its own key.
    let switched = a
        .put(
            "/api/ai/settings",
            json!({ "provider": "openai", "model": "gpt-test" }),
        )
        .await;
    assert_eq!(switched.status, StatusCode::BAD_REQUEST);
    assert_eq!(switched.body["error"], "Enter your OpenAI API key");

    // A key that no longer decrypts (JWT_SECRET changed) asks to be re-entered.
    sqlx::query("UPDATE settings SET ai_api_key_enc = 'v1:AAAA' WHERE account_id = $1")
        .bind(a.id)
        .execute(&pool)
        .await
        .unwrap();
    let unreadable = a.get("/api/ai/status").await.body;
    assert_eq!(unreadable["configured"], false);
    assert_eq!(unreadable["key_unreadable"], true);
    let blocked = a
        .post("/api/ai/suggest-menu", json!({ "client_id": 1 }))
        .await;
    assert_eq!(blocked.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(blocked.body["code"], "API_KEY_MISSING");
    assert!(
        blocked.body["error"]
            .as_str()
            .unwrap()
            .contains("Enter it again")
    );

    // Removing the settings falls back to the server's key.
    let removed = a.delete("/api/ai/settings").await;
    assert_eq!(removed.body["source"], "server");
    assert_eq!(removed.body["provider"], Value::Null);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn ai_settings_are_validated(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Checked AI Kitchen").await;
    let status = c.get("/api/ai/status").await.body;
    assert_eq!(status["configured"], false);
    assert_eq!(status["source"], Value::Null);
    assert_eq!(status["server_key"], false);
    assert_eq!(status["allow_private_urls"], false);

    for (body, error) in [
        (json!({}), "Choose an AI provider"),
        (json!({ "provider": "skynet" }), "Choose an AI provider"),
        (
            json!({ "provider": "openai", "api_key": "k" }),
            "Enter the model to use with OpenAI",
        ),
        (
            json!({ "provider": "openai", "model": "m" }),
            "Enter your OpenAI API key",
        ),
        (
            json!({ "provider": "custom", "model": "m" }),
            "Enter the base URL for Custom (OpenAI-compatible)",
        ),
        (
            json!({ "provider": "custom", "model": "m", "base_url": "http://api.example.com/v1" }),
            "Base URL must start with https://",
        ),
        (
            json!({ "provider": "custom", "model": "m", "base_url": "https://127.0.0.1:11434/v1" }),
            "Base URL must be a public address",
        ),
        (
            json!({ "provider": "gemini", "model": "m", "api_key": "k",
                    "base_url": "https://169.254.169.254/v1" }),
            "Base URL must be a public address",
        ),
        (
            json!({ "provider": "openai", "model": "m", "api_key": "k".repeat(501) }),
            "API key is too long",
        ),
    ] {
        let r = c.put("/api/ai/settings", body.clone()).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(r.body["error"], error, "{body}");
    }

    // Claude needs only a key: the models default.
    let claude = c
        .put(
            "/api/ai/settings",
            json!({ "provider": "anthropic", "api_key": "sk-ant-mine" }),
        )
        .await;
    assert_eq!(claude.status, StatusCode::OK, "{}", claude.body);
    assert_eq!(claude.body["configured"], true);
    assert_eq!(claude.body["source"], "account");
    assert_eq!(claude.body["model"], Value::Null);
    assert_eq!(claude.body["base_url"], Value::Null);
    assert_eq!(claude.body["key_hint"], "mine");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn security_headers_and_spa_serving(pool: PgPool) {
    let dist = std::env::temp_dir().join(format!("chef-dist-{}", std::process::id()));
    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(
        dist.join("index.html"),
        "<!doctype html><title>Chef</title>",
    )
    .unwrap();
    std::fs::write(dist.join("assets/app.js"), "console.log(1)").unwrap();
    for file in ["big.js", "font.woff2", "shot.webp"] {
        std::fs::write(dist.join("assets").join(file), "x".repeat(4096)).unwrap();
    }
    std::fs::write(dist.join("manifest.webmanifest"), r#"{"name":"Chef"}"#).unwrap();
    std::fs::write(
        dist.join("sw.js"),
        "self.addEventListener('fetch', () => {})",
    )
    .unwrap();
    let (app, _) = app_with(
        pool.clone(),
        Config {
            client_dist: Some(dist.to_string_lossy().into_owned()),
            ..Config::for_tests(JWT_SECRET)
        },
    );

    let api = get("/api/clients").send(&app).await;
    assert_eq!(api.status, StatusCode::UNAUTHORIZED);
    let csp = api.headers["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com"));
    assert!(csp.contains("font-src 'self' data: https://fonts.gstatic.com"));
    assert_eq!(api.headers["x-frame-options"], "SAMEORIGIN");
    assert_eq!(api.headers["x-content-type-options"], "nosniff");

    let page = get("/clients/42").send(&app).await;
    assert_eq!(page.status, StatusCode::OK);
    assert!(
        page.text.contains("<title>Chef</title>"),
        "client routes get index.html"
    );
    assert_eq!(
        page.headers["cache-control"], "no-cache",
        "index.html revalidates"
    );
    let asset = get("/assets/app.js").send(&app).await;
    assert_eq!(asset.text, "console.log(1)");
    assert_eq!(
        asset.headers["cache-control"], "public, max-age=31536000, immutable",
        "hashed build assets are cached for good"
    );
    // Files are gzipped for browsers that take it (pictures and fonts aren't);
    // API responses never are.
    let script = get("/assets/big.js").accept_gzip().send(&app).await;
    assert_eq!(script.status, StatusCode::OK);
    assert_eq!(script.headers["content-encoding"], "gzip");
    assert_eq!(
        script.headers["cache-control"],
        "public, max-age=31536000, immutable"
    );
    let plain = get("/assets/big.js").send(&app).await;
    assert!(!plain.headers.contains_key("content-encoding"));
    for path in ["/assets/font.woff2", "/assets/shot.webp", "/api/clients"] {
        let res = get(path).accept_gzip().send(&app).await;
        assert!(!res.headers.contains_key("content-encoding"), "{path}");
    }
    // A missing build asset (an old chunk after a deploy) is a 404, not
    // index.html served as JavaScript.
    let gone = get("/assets/old-chunk.js").send(&app).await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND);
    assert!(!gone.text.contains("<title>Chef</title>"));
    // The installable app: the manifest with its own type, and the service
    // worker revalidated on every update check.
    let manifest = get("/manifest.webmanifest").send(&app).await;
    assert_eq!(manifest.status, StatusCode::OK);
    assert_eq!(
        manifest.headers["content-type"],
        "application/manifest+json"
    );
    assert_eq!(manifest.headers["cache-control"], "no-cache");
    let sw = get("/sw.js").send(&app).await;
    assert_eq!(sw.status, StatusCode::OK);
    assert!(
        sw.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/javascript")
    );
    assert_eq!(sw.headers["cache-control"], "no-cache");
    let csp = sw.headers["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("worker-src 'self'"), "{csp}");
    assert!(
        csp.contains("default-src 'self'"),
        "manifest-src falls back to it"
    );
    let (_, cookie) = common::make_account(&pool, "SPA Kitchen").await;
    let unknown = get("/api/nope").cookie(cookie).send(&app).await;
    assert_eq!(
        unknown.body,
        json!({ "error": "Not found", "code": "NOT_FOUND" })
    );
    std::fs::remove_dir_all(&dist).unwrap();
}

/// Link previews read the HTML the server sends, so each page of the public
/// website gets its own title, description and Open Graph tags there; other
/// pages keep index.html's.
#[sqlx::test(migrator = "MIGRATOR")]
async fn public_pages_have_their_own_link_previews(pool: PgPool) {
    let dist = std::env::temp_dir().join(format!("chef-dist-meta-{}", std::process::id()));
    std::fs::create_dir_all(&dist).unwrap();
    std::fs::write(
        dist.join("index.html"),
        r#"<!doctype html><head><title>Platebook</title>
<meta name="description" content="Generic." />
<meta property="og:title" content="Platebook" />
<meta property="og:description" content="Generic." />
<meta name="twitter:title" content="Platebook" />
<meta name="twitter:description" content="Generic." /></head><div id="root"></div>"#,
    )
    .unwrap();
    let (app, _) = app_with(
        pool.clone(),
        Config {
            client_dist: Some(dist.to_string_lossy().into_owned()),
            ..Config::for_tests(JWT_SECRET)
        },
    );

    for path in ["/cake-price-calculator", "/cake-price-calculator/"] {
        let page = get(path).send(&app).await;
        assert_eq!(page.status, StatusCode::OK, "{path}");
        assert!(
            page.text
                .contains("<title>Free cake price calculator | Menustead</title>"),
            "{path}: {}",
            page.text
        );
        assert!(page.text.contains(
            r#"<meta property="og:title" content="Free cake price calculator | Menustead" />"#
        ));
        assert!(
            page.text
                .contains("Price a custom cake from what it really costs")
        );
        assert!(!page.text.contains("Generic."), "{path}: {}", page.text);
        assert!(
            page.text.contains(r#"<div id="root"></div>"#),
            "still the app"
        );
        assert!(
            page.headers["content-type"]
                .to_str()
                .unwrap()
                .starts_with("text/html")
        );
        assert!(
            page.headers.contains_key("content-security-policy"),
            "security headers still apply"
        );
    }
    for (path, title) in [
        ("/", "private chefs and home bakers</title>"),
        ("/welcome", "private chefs and home bakers</title>"),
        (
            "/privacy",
            "<title>Privacy and your data | Menustead</title>",
        ),
    ] {
        let page = get(path).send(&app).await;
        assert!(page.text.contains(title), "{path}: {}", page.text);
        assert!(!page.text.contains("Generic."), "{path}");
    }
    let other = get("/clients/42").send(&app).await;
    assert!(other.text.contains("<title>Platebook</title>"));
    assert!(other.text.contains("Generic."));
    std::fs::remove_dir_all(&dist).unwrap();
}

/// A failed meal-plan or invoice email is remembered (so the screens can say
/// so after the chef leaves) and cleared by the next successful send. SMTP
/// here points at a closed local port: the connection is refused, retried
/// once, and the request fails.
#[sqlx::test(migrator = "MIGRATOR")]
async fn failed_emails_are_recorded_and_cleared_by_a_retry(pool: PgPool) {
    let mut broken = common::test_config();
    broken.email_host = "127.0.0.1".into();
    broken.email_port = 1;
    broken.email_user = "chef".into();
    broken.email_pass = "secret".into();
    let (broken_app, _) = app_with(pool.clone(), broken);
    let (working_app, state) = app_with(pool.clone(), common::test_config());

    let c = Chef::new(&pool, &broken_app, "Flaky Mail Kitchen").await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "email": "jo@example.com" }),
        )
        .await;
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-03-15" }),
        )
        .await;
    let session_url = format!("/api/sessions/{}", s.body["id"]);
    let inv = c
        .post(
            &format!("/api/invoices/from-client/{}", client.body["id"]),
            json!({}),
        )
        .await;
    let invoice_url = format!("/api/invoices/{}", inv.body["id"]);

    // Fresh rows: nothing sent, nothing failed.
    let fresh = c.get(&session_url).await.body;
    assert!(fresh["pdf_email_failed_at"].is_null() && fresh["pdf_emailed_at"].is_null());
    let fresh = c.get(&invoice_url).await.body;
    assert!(fresh["email_failed_at"].is_null() && fresh["emailed_at"].is_null());

    // SMTP down: both sends fail, and the failure is recorded.
    let failed = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(failed.status, StatusCode::BAD_GATEWAY, "{}", failed.body);
    let failed = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(failed.status, StatusCode::BAD_GATEWAY, "{}", failed.body);
    let session = c.get(&session_url).await.body;
    assert!(session["pdf_email_failed_at"].is_string(), "{session}");
    assert!(session["pdf_emailed_at"].is_null());
    let invoice = c.get(&invoice_url).await.body;
    assert!(invoice["email_failed_at"].is_string(), "{invoice}");
    assert!(invoice["emailed_at"].is_null());
    assert_eq!(
        invoice["status"], "draft",
        "a failed send doesn't mark it sent"
    );

    // Retry with mail working: the failure clears and the send is recorded.
    let c = Chef {
        app: working_app,
        ..c
    };
    let ok = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
    let ok = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
    let session = c.get(&session_url).await.body;
    assert!(session["pdf_email_failed_at"].is_null(), "{session}");
    assert!(session["pdf_emailed_at"].is_string());
    let invoice = c.get(&invoice_url).await.body;
    assert!(invoice["email_failed_at"].is_null(), "{invoice}");
    assert!(invoice["emailed_at"].is_string());
    assert_eq!(invoice["status"], "sent");
    assert_eq!(state.outbox.messages().len(), 2);
}

/// Polls the chef's view of an intake until `done` holds (booking emails are
/// sent in the background, and a failed one is retried after 2 seconds).
async fn intake_once(c: &Chef, url: &str, done: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..100 {
        let intake = c.get(url).await.body;
        if done(&intake) {
            return intake;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!(
        "intake never reached the expected state: {}",
        c.get(url).await.body
    );
}

/// A failed booking confirmation (to the client) or new-booking alert (to the
/// chef) is recorded on the intake, and the chef's "Try again" resends the
/// confirmation and clears the failure.
#[sqlx::test(migrator = "MIGRATOR")]
async fn failed_booking_emails_are_recorded_and_the_confirmation_can_be_resent(pool: PgPool) {
    let mut broken = common::test_config();
    broken.email_host = "127.0.0.1".into();
    broken.email_port = 1;
    broken.email_user = "chef".into();
    broken.email_pass = "secret".into();
    let (broken_app, _) = app_with(pool.clone(), broken);
    let (working_app, state) = app_with(pool.clone(), common::test_config());

    let c = Chef::new(&pool, &broken_app, "Flaky Booking Kitchen").await;
    let intake = submit_intake(&broken_app, "flaky-booking-kitchen").await;
    assert!(intake["confirmation_email_failed_at"].is_null());
    let url = format!("/api/intake/{}", intake["id"]);

    // SMTP down: both background sends fail, and both failures are recorded.
    let failed = intake_once(&c, &url, |i| {
        i["confirmation_email_failed_at"].is_string() && i["chef_alert_failed_at"].is_string()
    })
    .await;
    assert!(failed["confirmation_emailed_at"].is_null(), "{failed}");
    // The list shows it too.
    let list = c.get("/api/intake").await.body;
    assert!(
        list[0]["confirmation_email_failed_at"].is_string(),
        "{list}"
    );

    // "Try again" while SMTP is still down fails and keeps the failure.
    let retry = c
        .post(&format!("{url}/resend-confirmation"), json!({}))
        .await;
    assert_eq!(retry.status, StatusCode::BAD_GATEWAY, "{}", retry.body);
    assert!(c.get(&url).await.body["confirmation_email_failed_at"].is_string());

    // With mail working, the resend goes to the client with their edit link
    // and clears the failure. The chef alert failure stays: it isn't resent.
    let c = Chef {
        app: working_app.clone(),
        ..c
    };
    let ok = c
        .post(&format!("{url}/resend-confirmation"), json!({}))
        .await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
    assert_eq!(ok.body["sent_to"], "lead@example.com");
    let mail = state.outbox.messages();
    assert_eq!(mail.len(), 1);
    assert_eq!(mail[0].to, "lead@example.com");
    assert!(
        mail[0]
            .text
            .contains(&format!("/intake/{}?token=", intake["id"])),
        "{}",
        mail[0].text
    );
    let resent = c.get(&url).await.body;
    assert!(resent["confirmation_email_failed_at"].is_null(), "{resent}");
    assert!(resent["confirmation_emailed_at"].is_string(), "{resent}");
    assert!(resent["chef_alert_failed_at"].is_string(), "{resent}");

    // Signed out: refused.
    assert_eq!(
        post_req(format!("{url}/resend-confirmation"), json!({}))
            .send(&working_app)
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );

    // An inquiry without an email address has nothing to resend.
    let no_email = post_req(
        "/api/intake",
        json!({ "slug": "flaky-booking-kitchen", "name": "Phone Only", "terms_accepted": true }),
    )
    .send(&working_app)
    .await;
    let res = c
        .post(
            &format!("/api/intake/{}/resend-confirmation", no_email.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST, "{}", res.body);
    assert_eq!(res.body["code"], "NO_EMAIL");
}

/// With mail working, a booking records the confirmation as sent and no
/// failures.
#[sqlx::test(migrator = "MIGRATOR")]
async fn delivered_booking_emails_are_recorded(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Steady Booking Kitchen").await;
    let intake = submit_intake(&app, "steady-booking-kitchen").await;
    let url = format!("/api/intake/{}", intake["id"]);
    let sent = intake_once(&c, &url, |i| i["confirmation_emailed_at"].is_string()).await;
    assert!(sent["confirmation_email_failed_at"].is_null(), "{sent}");
    assert!(sent["chef_alert_failed_at"].is_null(), "{sent}");
}

/// The client's edit link returns what they filled in, never the chef's
/// private notes, payment details or bookkeeping; the chef still sees all.
#[sqlx::test(migrator = "MIGRATOR")]
async fn the_clients_edit_link_never_returns_chef_only_fields(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Private Notes Kitchen").await;
    let intake = submit_intake(&app, "private-notes-kitchen").await;
    let (id, token) = (&intake["id"], intake["edit_token"].as_str().unwrap());
    let chef_view = c
        .put(
            &format!("/api/intake/{id}"),
            json!({ "internal_notes": "Haggles on price", "payment_notes": "Owes $40",
                    "status": "reviewed_by_chef" }),
        )
        .await;
    assert_eq!(chef_view.body["internal_notes"], "Haggles on price");

    let url = format!("/api/intake/{id}?token={token}");
    let read = get(url.clone()).send(&app).await;
    let edit = put_req(url, json!({ "phone": "555-0102" }))
        .send(&app)
        .await;
    for res in [&read, &edit] {
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        let body = res.body.as_object().unwrap();
        for key in [
            "internal_notes",
            "payment_notes",
            "stripe_session_id",
            "stripe_payment_intent",
            "converted_client_id",
            "pdf_path",
            "account_id",
        ] {
            assert!(!body.contains_key(key), "{key} leaked: {}", res.body);
        }
        // What the booking form needs is all there.
        assert_eq!(body["name"], "Lead");
        assert_eq!(body["allergens"], json!(["Soy"]));
        assert_eq!(body["kitchen_notes"], "Gas stove");
        assert_eq!(body["chef_slug"], "private-notes-kitchen");
        assert_eq!(body["status"], "reviewed_by_chef");
    }
    assert_eq!(edit.body["phone"], "555-0102");

    // The chef's own view is unchanged.
    let chef_read = c.get(&format!("/api/intake/{id}")).await.body;
    assert_eq!(chef_read["internal_notes"], "Haggles on price");
    assert_eq!(chef_read["payment_notes"], "Owes $40");
    assert_eq!(chef_read["phone"], "555-0102");
}

/// Deleting an intake hides it but keeps it and its payment history: it
/// leaves the inbox, the client's link and every action, shows under
/// ?deleted=1 and comes back with POST /restore.
#[sqlx::test(migrator = "MIGRATOR")]
async fn deleted_intakes_are_kept_and_can_be_restored(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Tidy Kitchen").await;
    let intake = submit_intake(&app, "tidy-kitchen").await;
    let (id, token) = (&intake["id"], intake["edit_token"].as_str().unwrap());
    let url = format!("/api/intake/{id}");
    let client_url = format!("{url}?token={token}");
    let paid = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "mark_paid_offline", "amount": 50 }),
        )
        .await;
    assert_eq!(paid.status, StatusCode::OK, "{}", paid.body);

    assert_eq!(c.delete(&url).await.status, StatusCode::OK);
    assert_eq!(
        c.delete(&url).await.status,
        StatusCode::NOT_FOUND,
        "already deleted"
    );

    // Out of the inbox, into the Deleted list; the chef can still open it.
    assert_eq!(c.get("/api/intake").await.body, json!([]));
    let deleted = c.get("/api/intake?deleted=1").await.body;
    assert_eq!(deleted.as_array().unwrap().len(), 1, "{deleted}");
    assert!(deleted[0]["deleted_at"].is_string());
    let chef_view = c.get(&url).await;
    assert_eq!(chef_view.status, StatusCode::OK);
    assert!(chef_view.body["deleted_at"].is_string());

    // The history is kept: the event still points at the intake.
    let timeline = c.get(&format!("{url}/payments")).await.body;
    assert_eq!(timeline.as_array().unwrap().len(), 1, "{timeline}");
    assert_eq!(timeline[0]["label"], "Mark Deposit Paid");
    assert_eq!(timeline[0]["event_type"], "manual.mark_paid_offline");
    assert_eq!(timeline[0]["amount"], 50.0);

    // Every action and the client's link answer 404 until it's restored.
    assert_eq!(
        get(client_url.clone()).send(&app).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        put_req(client_url.clone(), json!({ "phone": "1" }))
            .send(&app)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    for res in [
        c.put(&url, json!({ "internal_notes": "x" })).await,
        c.post(&format!("{url}/convert"), json!({})).await,
        c.post(&format!("{url}/resend-confirmation"), json!({}))
            .await,
        c.post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "waive" }),
        )
        .await,
    ] {
        assert_eq!(res.status, StatusCode::NOT_FOUND, "{}", res.body);
    }

    let restored = c.post(&format!("{url}/restore"), json!({})).await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.body);
    assert!(restored.body["deleted_at"].is_null());
    assert_eq!(restored.body["payment_status"], "paid_offline");
    assert_eq!(
        c.post(&format!("{url}/restore"), json!({})).await.status,
        StatusCode::NOT_FOUND,
        "not deleted"
    );
    assert_eq!(c.get("/api/intake").await.body[0]["id"], *id);
    assert_eq!(
        get(client_url).send(&app).await.status,
        StatusCode::OK,
        "the client's link works again"
    );
}

/// The client pays from their own booking page with the edit token: no token
/// or a bad one is refused, a waived or paid deposit can't be charged, a
/// checkout already paid gives 409, and the chef can copy that page's link.
#[sqlx::test(migrator = "MIGRATOR")]
async fn clients_pay_the_deposit_from_their_booking_page(pool: PgPool) {
    let fake = fake_stripe().await;
    let (app, _) = app_with(pool.clone(), stripe_config(&fake.url));
    let c = Chef::new(&pool, &app, "Deposit Kitchen").await;
    c.put("/api/settings", json!({ "deposit_cents": 5000 }))
        .await;
    let intake = submit_intake(&app, "deposit-kitchen").await;
    let (id, token) = (&intake["id"], intake["edit_token"].as_str().unwrap());
    let url = format!("/api/intake/{id}/checkout");

    assert_eq!(
        post_req(url.clone(), json!({})).send(&app).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post_req(format!("{url}?token=bad"), json!({}))
            .send(&app)
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    let paid = post_req(format!("{url}?token={token}"), json!({}))
        .send(&app)
        .await;
    assert_eq!(paid.status, StatusCode::OK, "{}", paid.body);
    assert_eq!(
        paid.body["checkout_url"],
        "https://checkout.stripe.test/cs_test_1"
    );

    // Their page now shows the deposit as in progress (and still hides the
    // chef's notes).
    let mine = get(format!("/api/intake/{id}?token={token}"))
        .send(&app)
        .await
        .body;
    assert_eq!(mine["payment_status"], "payment_pending", "{mine}");
    assert_eq!(mine["booking_fee_amount"], 50.0);
    assert!(mine.get("payment_notes").is_none());

    // The first checkout was paid but the webhook hasn't arrived yet: no
    // second charge.
    *fake.status.lock().unwrap() = "complete".into();
    let again = post_req(format!("{url}?token={token}"), json!({}))
        .send(&app)
        .await;
    assert_eq!(again.status, StatusCode::CONFLICT, "{}", again.body);
    assert_eq!(again.body["code"], "ALREADY_PAID");
    assert_eq!(fake.created.lock().unwrap().len(), 1);

    // Waiving a deposit the client has just paid is refused, so the payment
    // isn't hidden behind "waived".
    let hidden = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "waive" }),
        )
        .await;
    assert_eq!(hidden.status, StatusCode::CONFLICT, "{}", hidden.body);
    assert_eq!(hidden.body["code"], "ALREADY_PAID");

    // A waived deposit can't be charged (here the checkout was left unpaid).
    *fake.status.lock().unwrap() = "open".into();
    let waive = c
        .post(
            "/api/payments/manual/action",
            json!({ "intake_id": id, "action": "waive" }),
        )
        .await;
    assert_eq!(waive.status, StatusCode::OK, "{}", waive.body);
    let waived = post_req(format!("{url}?token={token}"), json!({}))
        .send(&app)
        .await;
    assert_eq!(waived.status, StatusCode::BAD_REQUEST, "{}", waived.body);
    assert_eq!(waived.body["code"], "DEPOSIT_SETTLED");

    // The chef's copy of the client's link opens their page.
    let link = c.get(&format!("/api/intake/{id}/client-link")).await;
    assert_eq!(link.status, StatusCode::OK, "{}", link.body);
    // Tokens carry the time they were minted, so compare what it does, not
    // the string from booking time.
    let link = link.body["url"].as_str().unwrap();
    let link_token = link
        .strip_prefix(&format!("http://localhost:5174/intake/{id}?token="))
        .unwrap_or_else(|| panic!("unexpected link: {link}"));
    let opened = get(format!("/api/intake/{id}?token={link_token}"))
        .send(&app)
        .await;
    assert_eq!(opened.status, StatusCode::OK, "{}", opened.body);
    assert_eq!(opened.body["name"], "Lead");

    // Deleted: no checkout, no link.
    c.delete(&format!("/api/intake/{id}")).await;
    c.post(
        "/api/payments/manual/action",
        json!({ "intake_id": id, "action": "reset" }),
    )
    .await;
    assert_eq!(
        post_req(format!("{url}?token={token}"), json!({}))
            .send(&app)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        c.get(&format!("/api/intake/{id}/client-link")).await.status,
        StatusCode::NOT_FOUND
    );

    // Online payments off (the default manual mode): 503.
    let manual = common::app(pool.clone());
    let m = Chef::new(&pool, &manual, "Manual Kitchen").await;
    let mi = submit_intake(&manual, "manual-kitchen").await;
    let off = post_req(
        format!(
            "/api/intake/{}/checkout?token={}",
            mi["id"],
            mi["edit_token"].as_str().unwrap()
        ),
        json!({}),
    )
    .send(&manual)
    .await;
    assert_eq!(off.status, StatusCode::SERVICE_UNAVAILABLE, "{}", off.body);
    drop(m);
}

/// The client pays an invoice from the link in its email: the link's token
/// only opens that invoice, the webhook marks it paid and logs the event
/// against it, a paid or void invoice can't be charged, and deleting an
/// unpaid invoice keeps its payment events (detached).
#[sqlx::test(migrator = "MIGRATOR")]
async fn clients_pay_invoices_from_their_invoice_link(pool: PgPool) {
    let fake = fake_stripe().await;
    let (app, state) = app_with(pool.clone(), stripe_config(&fake.url));
    let c = Chef::new(&pool, &app, "Invoice Pay Kitchen").await;
    let cid = c
        .post(
            "/api/clients",
            json!({ "name": "Jo", "email": "jo@example.com" }),
        )
        .await
        .body["id"]
        .clone();
    let new_invoice = |amount: i64| {
        let c = &c;
        let cid = cid.clone();
        async move {
            let inv = c
                .post(
                    "/api/invoices",
                    json!({ "client_id": cid, "client_name": "Jo", "client_email": "jo@example.com",
                            "internal_notes": "slow payer", "materials_cost": 43.21,
                            "line_items": [{ "description": "Meal prep", "quantity": 1, "unit_price": amount }] }),
                )
                .await;
            assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
            inv.body["id"].as_i64().unwrap()
        }
    };
    let id = new_invoice(120).await;

    // The invoice email carries the pay link.
    let sent = c
        .post(&format!("/api/invoices/{id}/email"), json!({}))
        .await;
    assert_eq!(sent.status, StatusCode::OK, "{}", sent.body);
    let mail = state.outbox.messages().pop().unwrap();
    assert!(mail.html.contains("Pay online"), "{}", mail.html);
    assert!(!mail.html.contains("43.21") && !mail.text.contains("43.21"));
    let link = mail
        .text
        .split("Pay online: ")
        .nth(1)
        .expect("pay link in the text part")
        .lines()
        .next()
        .unwrap()
        .to_string();
    let token = link
        .strip_prefix(&format!("http://localhost:5174/invoice/{id}?token="))
        .unwrap_or_else(|| panic!("unexpected link: {link}"))
        .to_string();

    // Only that token opens it: none, a bad one, or an intake token for the
    // same number are refused.
    let view = format!("/api/invoices/{id}/public");
    assert_eq!(
        get(view.clone()).send(&app).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get(format!("{view}?token=bad")).send(&app).await.status,
        StatusCode::FORBIDDEN
    );
    let intake_token = chef_server::intake_token::make_token("test-intake-secret", id);
    assert_eq!(
        get(format!("{view}?token={intake_token}"))
            .send(&app)
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    let mine = get(format!("{view}?token={token}")).send(&app).await;
    assert_eq!(mine.status, StatusCode::OK, "{}", mine.body);
    assert_eq!(mine.body["total"], 120.0);
    assert_eq!(mine.body["status"], "sent");
    assert_eq!(mine.body["line_items"][0]["description"], "Meal prep");
    assert_eq!(mine.body["can_pay_online"], true);
    // How the chef takes payment: null until they set it, then their text.
    assert_eq!(mine.body["payment_methods"], Value::Null);
    let set = c
        .put(
            "/api/settings",
            json!({ "payment_methods": "  Venmo or check  " }),
        )
        .await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.body);
    let mine = get(format!("{view}?token={token}")).send(&app).await;
    assert_eq!(mine.body["payment_methods"], "Venmo or check");
    for key in [
        "internal_notes",
        "materials_cost",
        "client_email",
        "account_id",
        "chef_email",
    ] {
        assert!(mine.body.get(key).is_none(), "{key} leaked: {}", mine.body);
    }

    // Pay: a Checkout for the total, naming the invoice, back to its page.
    let pay = post_req(
        format!("/api/invoices/{id}/checkout?token={token}"),
        json!({}),
    )
    .send(&app)
    .await;
    assert_eq!(pay.status, StatusCode::OK, "{}", pay.body);
    let (_, form) = fake.created.lock().unwrap()[0].clone();
    assert!(form.contains("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=12000"));
    assert!(form.contains(&format!(
        "payment_intent_data%5Bmetadata%5D%5Binvoice_id%5D={id}"
    )));
    assert!(
        form.contains(&format!(
            "success_url=http%3A%2F%2Flocalhost%3A5174%2Finvoice%2F{id}%3Ftoken%3D"
        )),
        "{form}"
    );
    assert!(form.contains("customer_email=jo%40example.com"));

    // The webhook marks it paid and logs the event against the invoice.
    let event = json!({
        "id": "evt_inv_1", "type": "checkout.session.completed",
        "data": { "object": { "payment_intent": "pi_9", "amount_total": 12000, "payment_status": "paid",
                              "metadata": { "invoice_id": id.to_string() } } }
    });
    assert_eq!(
        send_webhook(&app, &event, WHSEC).await.body,
        json!({ "received": true })
    );
    let paid = c.get(&format!("/api/invoices/{id}")).await.body;
    assert_eq!(paid["status"], "paid", "{paid}");
    assert!(paid["paid_at"].is_string());
    let logged: (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT invoice_id, intake_id FROM payment_events WHERE stripe_event_id = 'evt_inv_1'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(logged, (Some(id), None));
    // The accountant export says it was paid online (the checkout is logged
    // at the moment the invoice is marked paid). The year it was paid in,
    // UTC (the account's default zone), so this holds across New Year.
    let paid_year = &paid["paid_at"].as_str().unwrap()[..4];
    let income = c
        .get(&format!("/api/costs/accountant/income?year={paid_year}"))
        .await;
    assert_eq!(income.status, StatusCode::OK, "{}", income.text);
    assert!(
        income.text.contains("\"Online (Stripe)\""),
        "{}",
        income.text
    );
    assert_eq!(
        send_webhook(&app, &event, WHSEC).await.body,
        json!({ "received": true, "skipped": "already processed" })
    );

    // Paid: no second charge; its page says so.
    let again = post_req(
        format!("/api/invoices/{id}/checkout?token={token}"),
        json!({}),
    )
    .send(&app)
    .await;
    assert_eq!(again.status, StatusCode::BAD_REQUEST, "{}", again.body);
    assert_eq!(again.body["code"], "INVOICE_SETTLED");
    assert_eq!(
        get(format!("{view}?token={token}")).send(&app).await.body["status"],
        "paid"
    );

    // The chef's copy of the link opens the same page.
    let copied = c.get(&format!("/api/invoices/{id}/client-link")).await;
    assert_eq!(copied.status, StatusCode::OK, "{}", copied.body);
    let copied_token = copied.body["url"]
        .as_str()
        .unwrap()
        .split("?token=")
        .nth(1)
        .unwrap()
        .to_string();
    assert_eq!(
        get(format!("{view}?token={copied_token}"))
            .send(&app)
            .await
            .status,
        StatusCode::OK
    );

    // A failed card on an unpaid invoice, which the chef then deletes: the
    // invoice goes, its payment event stays (detached).
    let other = new_invoice(80).await;
    let failed = json!({
        "id": "evt_inv_2", "type": "payment_intent.payment_failed",
        "data": { "object": { "status": "requires_payment_method",
                              "metadata": { "invoice_id": other.to_string() } } }
    });
    send_webhook(&app, &failed, WHSEC).await;
    assert_eq!(
        c.get(&format!("/api/invoices/{other}")).await.body["status"],
        "draft",
        "a failed payment changes nothing"
    );
    let removed = c.delete(&format!("/api/invoices/{other}")).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.body);
    let kept: Option<i64> = sqlx::query_scalar(
        "SELECT invoice_id FROM payment_events WHERE stripe_event_id = 'evt_inv_2'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(kept, None);

    // Void: can't be paid.
    let voided = new_invoice(50).await;
    c.put(
        &format!("/api/invoices/{voided}"),
        json!({ "status": "void", "line_items": [{ "description": "x", "quantity": 1, "unit_price": 50 }] }),
    )
    .await;
    let void_token = chef_server::intake_token::make_invoice_token("test-intake-secret", voided);
    let refused = post_req(
        format!("/api/invoices/{voided}/checkout?token={void_token}"),
        json!({}),
    )
    .send(&app)
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    assert_eq!(refused.body["code"], "INVOICE_SETTLED");
}

/// A checkout the client opened charges the total it was opened with. When
/// the chef changes the total, marks the invoice paid or void, or deletes it,
/// the open checkout is expired first; edits that leave the total alone keep
/// it. One the client just completed blocks the edit (409) until the webhook
/// lands, and an unreachable Stripe blocks it with 502, saving nothing.
#[sqlx::test(migrator = "MIGRATOR")]
async fn changing_an_invoice_closes_the_clients_open_checkout(pool: PgPool) {
    let fake = fake_stripe().await;
    let (app, _) = app_with(pool.clone(), stripe_config(&fake.url));
    let c = Chef::new(&pool, &app, "Reprice Kitchen").await;
    let body = |amount: i64, extra: Value| {
        let mut b = json!({ "client_name": "Jo", "client_email": "jo@example.com",
                            "line_items": [{ "description": "Meal prep", "quantity": 1, "unit_price": amount }] });
        b.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        b
    };
    let create = |amount: i64| {
        let (c, b) = (&c, body(amount, json!({})));
        async move {
            let inv = c.post("/api/invoices", b).await;
            assert_eq!(inv.status, StatusCode::CREATED, "{}", inv.body);
            inv.body["id"].as_i64().unwrap()
        }
    };
    let open_checkout = |id: i64| {
        let app = app.clone();
        async move {
            let token = chef_server::intake_token::make_invoice_token("test-intake-secret", id);
            let pay = post_req(
                format!("/api/invoices/{id}/checkout?token={token}"),
                json!({}),
            )
            .send(&app)
            .await;
            assert_eq!(pay.status, StatusCode::OK, "{}", pay.body);
            pay.body["session_id"].as_str().unwrap().to_string()
        }
    };
    let stored = |id: i64| {
        let pool = pool.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT stripe_session_id FROM invoices WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let expired = || fake.expired.lock().unwrap().clone();

    let id = create(120).await;
    let first = open_checkout(id).await;

    // Same total, other fields changed: the checkout stays open.
    let kept = c
        .put(
            &format!("/api/invoices/{id}"),
            body(120, json!({ "message": "Thanks!" })),
        )
        .await;
    assert_eq!(kept.status, StatusCode::OK, "{}", kept.body);
    assert!(expired().is_empty());
    assert_eq!(stored(id).await.as_deref(), Some(first.as_str()));

    // New total: the old checkout is expired and forgotten; the next one
    // charges the new amount without touching the old one again.
    let repriced = c
        .put(&format!("/api/invoices/{id}"), body(150, json!({})))
        .await;
    assert_eq!(repriced.status, StatusCode::OK, "{}", repriced.body);
    assert_eq!(expired(), vec![first.clone()]);
    assert_eq!(stored(id).await, None);
    let second = open_checkout(id).await;
    let (_, form) = fake.created.lock().unwrap().last().unwrap().clone();
    assert!(form.contains("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=15000"));
    assert_eq!(expired(), vec![first.clone()]);

    // The client already paid: the edit is refused and nothing changes.
    *fake.status.lock().unwrap() = "complete".into();
    let late = c
        .put(&format!("/api/invoices/{id}"), body(200, json!({})))
        .await;
    assert_eq!(late.status, StatusCode::CONFLICT, "{}", late.body);
    assert_eq!(late.body["code"], "ALREADY_PAID");
    let unchanged = c.get(&format!("/api/invoices/{id}")).await.body;
    assert_eq!(unchanged["total"], 150.0);
    assert_eq!(stored(id).await.as_deref(), Some(second.as_str()));
    *fake.status.lock().unwrap() = "open".into();

    // Voided by the chef (same total): closed.
    let voided = c
        .put(
            &format!("/api/invoices/{id}"),
            body(150, json!({ "status": "void" })),
        )
        .await;
    assert_eq!(voided.status, StatusCode::OK, "{}", voided.body);
    assert_eq!(expired(), vec![first.clone(), second.clone()]);

    // Marked paid by hand (cash): closed.
    let cash = create(80).await;
    let third = open_checkout(cash).await;
    c.put(
        &format!("/api/invoices/{cash}"),
        body(80, json!({ "status": "paid" })),
    )
    .await;
    assert_eq!(expired().last(), Some(&third));

    // A partial update (no line_items) follows the same rule: a new due date
    // keeps the checkout, a new tax rate reprices and closes it, and so does
    // marking the invoice paid with just its status.
    let partial = create(90).await;
    let fifth = open_checkout(partial).await;
    let dated = c
        .put(
            &format!("/api/invoices/{partial}"),
            json!({ "due_date": "2026-12-31" }),
        )
        .await;
    assert_eq!(dated.status, StatusCode::OK, "{}", dated.body);
    assert_eq!(dated.body["total"], 90.0);
    assert_eq!(stored(partial).await.as_deref(), Some(fifth.as_str()));
    let taxed = c
        .put(
            &format!("/api/invoices/{partial}"),
            json!({ "tax_rate": 10 }),
        )
        .await;
    assert_eq!(taxed.status, StatusCode::OK, "{}", taxed.body);
    assert_eq!(taxed.body["total"], 99.0);
    assert_eq!(expired().last(), Some(&fifth));
    assert_eq!(stored(partial).await, None);
    let sixth = open_checkout(partial).await;
    let settled = c
        .put(
            &format!("/api/invoices/{partial}"),
            json!({ "status": "paid" }),
        )
        .await;
    assert_eq!(settled.status, StatusCode::OK, "{}", settled.body);
    assert_eq!(settled.body["total"], 99.0);
    assert_eq!(expired().last(), Some(&sixth));

    // Deleted: closed before it goes.
    let gone = create(60).await;
    let fourth = open_checkout(gone).await;
    let removed = c.delete(&format!("/api/invoices/{gone}")).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.body);
    assert_eq!(expired().last(), Some(&fourth));

    // Paid online: the webhook keeps the (completed) session id; later saves
    // of the paid invoice don't ask Stripe about it again, and can't reprice it.
    let online = create(70).await;
    open_checkout(online).await;
    *fake.status.lock().unwrap() = "complete".into();
    let event = json!({
        "id": "evt_reprice_1", "type": "checkout.session.completed",
        "data": { "object": { "amount_total": 7000, "payment_status": "paid",
                              "metadata": { "invoice_id": online.to_string() } } }
    });
    send_webhook(&app, &event, WHSEC).await;
    let after = c
        .put(
            &format!("/api/invoices/{online}"),
            body(70, json!({ "internal_notes": "Thank you!" })),
        )
        .await;
    assert_eq!(after.status, StatusCode::OK, "{}", after.body);
    assert_eq!(after.body["status"], "paid");
    assert_eq!(after.body["internal_notes"], "Thank you!");
    let repriced = c
        .put(&format!("/api/invoices/{online}"), body(75, json!({})))
        .await;
    assert_eq!(repriced.status, StatusCode::CONFLICT, "{}", repriced.body);
    assert_eq!(repriced.body["code"], "STATUS_LOCKED");
    *fake.status.lock().unwrap() = "open".into();

    // Stripe unreachable: 502, the invoice keeps its total and its checkout.
    let (down, _) = app_with(pool.clone(), stripe_config("http://127.0.0.1:9"));
    let stuck = create(40).await;
    sqlx::query("UPDATE invoices SET stripe_session_id = 'cs_test_down' WHERE id = $1")
        .bind(stuck)
        .execute(&pool)
        .await
        .unwrap();
    let refused = put_req(format!("/api/invoices/{stuck}"), body(45, json!({})))
        .cookie(&c.cookie)
        .send(&down)
        .await;
    assert_eq!(refused.status, StatusCode::BAD_GATEWAY, "{}", refused.body);
    assert_eq!(refused.body["code"], "STRIPE_UNAVAILABLE");
    assert_eq!(
        c.get(&format!("/api/invoices/{stuck}")).await.body["total"],
        40.0
    );
    assert_eq!(stored(stuck).await.as_deref(), Some("cs_test_down"));
}

/// Without online payments the invoice email has no pay link.
#[sqlx::test(migrator = "MIGRATOR")]
async fn invoice_emails_have_no_pay_link_without_online_payments(pool: PgPool) {
    let (app, state) = app_with(pool.clone(), common::test_config());
    let c = Chef::new(&pool, &app, "Manual Invoice Kitchen").await;
    let inv = c
        .post(
            "/api/invoices",
            json!({ "client_name": "Jo", "client_email": "jo@example.com",
                    "line_items": [{ "description": "Meal prep", "quantity": 1, "unit_price": 90 }] }),
        )
        .await;
    let sent = c
        .post(
            &format!("/api/invoices/{}/email", inv.body["id"]),
            json!({}),
        )
        .await;
    assert_eq!(sent.status, StatusCode::OK, "{}", sent.body);
    let mail = state.outbox.messages().pop().unwrap();
    assert!(!mail.text.contains("Pay online"), "{}", mail.text);
    assert!(!mail.html.contains("/invoice/"), "{}", mail.html);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn intake_fields_are_bounded_and_the_edit_link_closes_on_booking(pool: PgPool) {
    let app = app(pool.clone());
    let c = Chef::new(&pool, &app, "Bounded Kitchen").await;
    let submit = |extra: Value| {
        let mut body = json!({ "slug": "bounded-kitchen", "name": "Lead", "terms_accepted": true });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        post_req("/api/intake", body)
    };
    for (extra, field) in [
        (
            json!({ "notes_for_chef": "A".repeat(5001) }),
            "notes_for_chef",
        ),
        (json!({ "name": "N".repeat(255) }), "name"),
        (json!({ "adults": -1 }), "adults"),
        (
            json!({ "number_of_meals": 99_999_999_999i64 }),
            "number_of_meals",
        ),
        (json!({ "allergens": "peanut" }), "allergens"),
        (json!({ "dietary_styles": { "a": 1 } }), "dietary_styles"),
    ] {
        let r = submit(extra.clone()).send(&app).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{extra}: {}", r.body);
        assert_eq!(r.body["field"], field);
        // Messages name the field the way the client reads it.
        let msg = r.body["error"].as_str().unwrap();
        assert!(!msg.contains('_'), "{msg}");
    }
    let r = submit(json!({ "notes_for_chef": "A".repeat(5001) }))
        .send(&app)
        .await;
    assert_eq!(r.body["error"], "Notes for chef is too long");

    let intake = submit_intake(&app, "bounded-kitchen").await;
    let id = intake["id"].as_i64().unwrap();
    let token = intake["edit_token"].as_str().unwrap();
    let edit_uri = format!("/api/intake/{id}?token={token}");
    // The edit link is held to the same rules as the form.
    for body in [
        json!({ "name": null }),
        json!({ "name": "" }),
        json!({ "email": "garbage" }),
        json!({ "allergens": "x" }),
    ] {
        let r = put_req(edit_uri.clone(), body.clone()).send(&app).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{body}: {}", r.body);
    }
    let ok = put_req(edit_uri.clone(), json!({ "phone": "555-0101" }))
        .send(&app)
        .await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);

    // Once the chef books it, the link can still be read but no longer edit.
    let converted = c
        .post(&format!("/api/intake/{id}/convert"), json!({}))
        .await;
    assert!(converted.status.is_success(), "{}", converted.body);
    let late = put_req(edit_uri.clone(), json!({ "phone": "555-0102" }))
        .send(&app)
        .await;
    assert_eq!(late.status, StatusCode::CONFLICT);
    assert_eq!(late.body["code"], "INTAKE_LOCKED");
    assert_eq!(get(edit_uri).send(&app).await.status, StatusCode::OK);
}
