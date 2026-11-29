// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Email through the Resend HTTPS API (`EMAIL_PROVIDER=resend`) against a
//! local fake: success, API errors, retries with one idempotency key, the
//! quota, a missing or wrong key, and the startup check. As with SMTP, a send
//! is reported only when the API answered success.

mod common;

use axum::http::StatusCode;
use base64::Engine;
use chef_server::config::{Config, EmailProvider};
use chef_server::db::MIGRATOR;
use chef_server::email::resend::{Check, check};
use common::resend::{FakeResend, KEY, Mode};
use common::*;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef_with_work(pool: &PgPool, app: &axum::Router, name: &str) -> (Chef, String, String) {
    let c = Chef::new(pool, app, name).await;
    c.put(
        "/api/settings",
        json!({ "business_name": name, "email": "chef@chef.example" }),
    )
    .await;
    let client = c
        .post(
            "/api/clients",
            json!({ "name": "Avery Household", "email": "avery@example.com" }),
        )
        .await;
    let s = c
        .post(
            "/api/sessions",
            json!({ "client_id": client.body["id"], "session_date": "2026-12-03" }),
        )
        .await;
    let inv = c
        .post(
            &format!("/api/invoices/from-client/{}", client.body["id"]),
            json!({}),
        )
        .await;
    (
        c,
        format!("/api/sessions/{}", s.body["id"]),
        format!("/api/invoices/{}", inv.body["id"]),
    )
}

fn assert_unsent_invoice(invoice: &Value) {
    assert_eq!(invoice["status"], "draft", "{invoice}");
    assert!(invoice["emailed_at"].is_null(), "{invoice}");
    assert!(invoice["email_failed_at"].is_string(), "{invoice}");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_send_the_api_accepts_is_reported_as_accepted_by_resend(pool: PgPool) {
    let fake = FakeResend::start(Mode::Accept).await;
    let (app, state) = app_with(pool.clone(), fake.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Resend Kitchen").await;

    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["delivery"], "resend");
    assert_eq!(res.body["sent_to"], "avery@example.com");
    let res = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["delivery"], "resend");

    let reqs = fake.requests();
    assert_eq!(reqs.len(), 2);
    for r in &reqs {
        assert_eq!(r.authorization, format!("Bearer {KEY}"));
        assert!(r.idempotency_key.starts_with("platebook-"), "{r:?}");
        assert_eq!(r.body["from"], "Platebook <mail@chef.example>");
        assert_eq!(r.body["to"], json!(["avery@example.com"]));
        assert_eq!(r.body["reply_to"], "chef@chef.example");
        assert!(r.body["html"].as_str().unwrap().contains("Avery"));
        assert!(!r.body["text"].as_str().unwrap().is_empty());
        let att = &r.body["attachments"][0];
        assert_eq!(att["content_type"], "application/pdf");
        assert!(att["filename"].as_str().unwrap().ends_with(".pdf"));
        let pdf = base64::engine::general_purpose::STANDARD
            .decode(att["content"].as_str().unwrap())
            .expect("attachment is base64");
        assert!(pdf.starts_with(b"%PDF"), "a real PDF is attached");
    }
    assert!(
        reqs[0].body["subject"]
            .as_str()
            .unwrap()
            .starts_with("Your invoice")
    );
    assert_ne!(
        reqs[0].idempotency_key, reqs[1].idempotency_key,
        "each message gets its own key"
    );
    assert!(
        state.outbox.messages().is_empty(),
        "Resend mode doesn't capture"
    );

    let invoice = c.get(&invoice_url).await.body;
    assert_eq!(invoice["status"], "sent");
    assert!(invoice["emailed_at"].is_string() && invoice["email_failed_at"].is_null());
    assert!(c.get(&session_url).await.body["pdf_emailed_at"].is_string());
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn an_api_error_is_never_reported_as_sent(pool: PgPool) {
    let fake = FakeResend::start(Mode::DomainNotVerified).await;
    let (app, _) = app_with(pool.clone(), fake.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Unverified Kitchen").await;

    // 403: the sender domain isn't verified. A settings problem, not retried.
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_NOT_CONFIGURED");
    assert!(
        !res.text.contains("chef.example domain"),
        "API detail stays in the log: {}",
        res.text
    );
    assert_eq!(fake.requests().len(), 1, "a 403 isn't retried");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);

    // 422: a bad recipient. Permanent, not retried.
    fake.set_mode(Mode::InvalidRecipient);
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_REJECTED");
    assert_eq!(fake.requests().len(), 2);
    assert_unsent_invoice(&c.get(&invoice_url).await.body);

    // 500 twice: retried once, then a transient failure.
    fake.set_mode(Mode::ServerError);
    let res = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_SEND_FAILED");
    let reqs = fake.requests();
    assert_eq!(reqs.len(), 4, "one retry, not more");
    let session = c.get(&session_url).await.body;
    assert!(session["pdf_emailed_at"].is_null() && session["pdf_email_failed_at"].is_string());

    // Daily quota: a clear message, not retried.
    fake.set_mode(Mode::DailyQuota);
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_QUOTA_EXCEEDED");
    assert_eq!(fake.requests().len(), 5, "a quota error isn't retried");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_retry_reuses_the_idempotency_key(pool: PgPool) {
    let fake = FakeResend::start(Mode::ServerErrorThenAccept(1)).await;
    let (app, _) = app_with(pool.clone(), fake.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Retry Kitchen").await;

    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let reqs = fake.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(
        reqs[0].idempotency_key, reqs[1].idempotency_key,
        "the retry can't make Resend send twice"
    );
    assert_eq!(c.get(&invoice_url).await.body["status"], "sent");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_missing_or_wrong_key_means_no_email(pool: PgPool) {
    let fake = FakeResend::start(Mode::Accept).await;

    // Missing key: no transport at all; nothing is sent or marked sent.
    let missing = Config {
        resend_api_key: String::new(),
        ..fake.config(test_config())
    };
    let (app, _) = app_with(pool.clone(), missing);
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Keyless Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_NOT_CONFIGURED");
    assert_eq!(c.get(&invoice_url).await.body["status"], "draft");
    let link = post(
        "/api/auth/forgot-password",
        json!({ "email": "x@example.com" }),
    )
    .send(&app)
    .await;
    assert_eq!(link.body["email_available"], false);
    assert!(fake.requests().is_empty(), "nothing reached Resend");

    // Wrong key: Resend answers 401; reported as a settings problem.
    let wrong = Config {
        resend_api_key: "re_wrong".into(),
        ..fake.config(test_config())
    };
    let (app, _) = app_with(pool.clone(), wrong);
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Wrong Key Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_NOT_CONFIGURED");
    assert!(!res.text.contains("re_wrong"), "the key is never echoed");
    assert_eq!(fake.requests().len(), 1, "a refused key isn't retried");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);
}

#[tokio::test]
async fn the_startup_check_says_whether_the_key_and_domain_work() {
    let fake = FakeResend::start(Mode::Accept).await;
    let cfg = fake.config(test_config());

    match check(&cfg).await {
        Check::Ok(msg) => assert!(msg.starts_with("Email provider: resend, verified"), "{msg}"),
        other => panic!("{other:?}"),
    }

    // A sending-only key can't list domains, but the 401 proves it's real.
    fake.set_mode(Mode::SendingOnlyKey);
    match check(&cfg).await {
        Check::Ok(msg) => assert!(
            msg.starts_with("Email provider: resend, verified") && msg.contains("sending-only"),
            "{msg}"
        ),
        other => panic!("{other:?}"),
    }
    fake.set_mode(Mode::Accept);

    let wrong = Config {
        resend_api_key: "re_wrong".into(),
        ..cfg.clone()
    };
    match check(&wrong).await {
        Check::Error(msg) => {
            assert!(
                msg.contains("NOT verified") && msg.contains("RESEND_API_KEY"),
                "{msg}"
            );
            assert!(!msg.contains("re_wrong"), "the key is never logged");
        }
        other => panic!("{other:?}"),
    }

    fake.domains.lock().unwrap()[0].1 = "pending".into();
    match check(&cfg).await {
        Check::Error(msg) => assert!(
            msg.contains("not verified") && msg.contains("pending"),
            "{msg}"
        ),
        other => panic!("{other:?}"),
    }
    let elsewhere = Config {
        email_from: "Platebook <mail@other.example>".into(),
        ..cfg.clone()
    };
    match check(&elsewhere).await {
        Check::Error(msg) => assert!(msg.contains("other.example"), "{msg}"),
        other => panic!("{other:?}"),
    }

    let testing = Config {
        email_from: "onboarding@resend.dev".into(),
        ..cfg.clone()
    };
    match check(&testing).await {
        Check::Warn(msg) => assert!(msg.contains("own address"), "{msg}"),
        other => panic!("{other:?}"),
    }

    let unreachable = Config {
        resend_api_base: "http://127.0.0.1:9".into(),
        email_provider: EmailProvider::Resend,
        ..cfg
    };
    match check(&unreachable).await {
        Check::Error(msg) => assert!(msg.contains("could not reach Resend"), "{msg}"),
        other => panic!("{other:?}"),
    }
}
