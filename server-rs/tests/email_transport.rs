// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Email through a real SMTP conversation (a local fake server): acceptance,
//! rejection, transient failure and retry, connection failure, timeout,
//! repeated clicks, and the sign-in/reset flows when the mail server fails.

mod common;

use std::time::{Duration, Instant};

use axum::http::StatusCode;
use chef_server::db::MIGRATOR;
use common::smtp::{FakeSmtp, Mode};
use common::*;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef_with_work(pool: &PgPool, app: &axum::Router, name: &str) -> (Chef, String, String) {
    let c = Chef::new(pool, app, name).await;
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
async fn accepted_mail_is_reported_as_accepted_by_the_mail_server(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let (app, state) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Accepting Kitchen").await;

    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["delivery"], "smtp");
    assert_eq!(res.body["sent_to"], "avery@example.com");
    let res = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["delivery"], "smtp");

    let mail = smtp.messages();
    assert_eq!(mail.len(), 2);
    for m in &mail {
        assert!(m.contains("To: avery@example.com"), "{m}");
        assert!(m.contains("application/pdf"), "PDF attached: {m}");
    }
    assert!(mail[0].contains("Subject: Your invoice"), "{}", mail[0]);
    assert!(
        state.outbox.messages().is_empty(),
        "SMTP mode doesn't capture"
    );

    let invoice = c.get(&invoice_url).await.body;
    assert_eq!(invoice["status"], "sent");
    assert!(invoice["emailed_at"].is_string() && invoice["email_failed_at"].is_null());
    assert!(c.get(&session_url).await.body["pdf_emailed_at"].is_string());
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_rejected_recipient_fails_without_retry_and_changes_nothing(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::RejectRecipient).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Rejected Kitchen").await;

    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_REJECTED");
    assert!(
        !res.text.contains("5.1.1"),
        "SMTP detail stays in the log: {}",
        res.text
    );
    assert_eq!(smtp.connections(), 1, "a permanent rejection isn't retried");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);

    let res = c.post(&format!("{session_url}/email-pdf"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    let session = c.get(&session_url).await.body;
    assert!(session["pdf_emailed_at"].is_null() && session["pdf_email_failed_at"].is_string());
    assert!(smtp.messages().is_empty());
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_transient_failure_is_retried_once(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::TransientThenAccept(1)).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Transient Kitchen").await;

    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(smtp.connections(), 2);
    assert_eq!(smtp.messages().len(), 1);
    assert_eq!(c.get(&invoice_url).await.body["status"], "sent");
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_refused_connection_fails_truthfully(pool: PgPool) {
    // Bind then drop a listener: nothing is on that port.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let config = chef_server::config::Config {
        email_port: port,
        ..smtp.config(test_config())
    };
    let (app, _) = app_with(pool.clone(), config);
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Refused Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_SEND_FAILED");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_silent_mail_server_times_out_instead_of_hanging(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Silent).await;
    let config = chef_server::config::Config {
        email_timeout: Duration::from_millis(500),
        ..smtp.config(test_config())
    };
    let (app, _) = app_with(pool.clone(), config);
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Silent Kitchen").await;
    let started = Instant::now();
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    // One bounded attempt: a timeout isn't retried (the server may have taken
    // the message and a retry could send it twice).
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_SEND_FAILED");
    assert_eq!(smtp.connections(), 1, "timeouts aren't retried");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn retry_after_the_mail_server_recovers_clears_the_failure(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::RejectRecipient).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Recovering Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY);
    assert_unsent_invoice(&c.get(&invoice_url).await.body);

    smtp.set_mode(Mode::Accept);
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let invoice = c.get(&invoice_url).await.body;
    assert_eq!(invoice["status"], "sent");
    assert!(invoice["emailed_at"].is_string() && invoice["email_failed_at"].is_null());
    assert_eq!(smtp.messages().len(), 1);
}

/// Concurrent clicks on one invoice, meal plan or confirmation send it exactly
/// once: the others are told it's being sent (or was just sent). The slow mail
/// server makes the requests overlap every time.
#[sqlx::test(migrator = "MIGRATOR")]
async fn concurrent_clicks_send_exactly_once(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::SlowAccept).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Clicky Kitchen").await;
    let intake = post(
        "/api/intake",
        json!({ "slug": "clicky-kitchen", "name": "Clicky Client",
                "email": "clicky.client@example.com", "terms_accepted": true }),
    )
    .send(&app)
    .await;
    assert_eq!(intake.status, StatusCode::CREATED, "{}", intake.body);
    let intake_id = intake.body["id"].as_i64().unwrap();
    let intake_url = format!("/api/intake/{intake_id}");
    // The submit sends the confirmation and the chef's alert in the
    // background: let both finish, then move the confirmation out of the
    // repeat window so a resend is allowed.
    for _ in 0..100 {
        let i = c.get(&intake_url).await.body;
        if i["confirmation_emailed_at"].is_string() && smtp.messages().len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    sqlx::query(
        "UPDATE client_intakes SET confirmation_emailed_at = now() - interval '1 hour' WHERE id = $1",
    )
    .bind(intake_id)
    .execute(&pool)
    .await
    .unwrap();

    for (url, what) in [
        (format!("{invoice_url}/email"), "invoice"),
        (format!("{session_url}/email-pdf"), "meal plan"),
        (format!("{intake_url}/resend-confirmation"), "confirmation"),
    ] {
        let sent_before = smtp.messages().len();
        let results = c.concurrently(4, || post(url.clone(), json!({}))).await;
        let statuses: Vec<_> = results
            .iter()
            .map(|r| (r.status, r.body["code"].clone()))
            .collect();
        let ok = results
            .iter()
            .filter(|r| r.status == StatusCode::OK)
            .count();
        let refused = results
            .iter()
            .filter(|r| {
                r.status == StatusCode::CONFLICT
                    && (r.body["code"] == "EMAIL_IN_PROGRESS"
                        || r.body["code"] == "EMAIL_JUST_SENT")
            })
            .count();
        let limited = results
            .iter()
            .filter(|r| r.status == StatusCode::TOO_MANY_REQUESTS)
            .count();
        assert_eq!(ok, 1, "{what}: exactly one send succeeds: {statuses:?}");
        assert_eq!(ok + refused + limited, 4, "{what}: {statuses:?}");
        assert_eq!(
            smtp.messages().len() - sent_before,
            1,
            "{what}: exactly one message reached the mail server"
        );
    }

    let invoice = c.get(&invoice_url).await.body;
    assert_eq!(invoice["status"], "sent");
    assert!(invoice["email_failed_at"].is_null());
    assert!(c.get(&session_url).await.body["pdf_emailed_at"].is_string());
}

/// A claim is cleared when the outcome is recorded, and one left behind by a
/// send that never finished expires instead of blocking the invoice forever.
#[sqlx::test(migrator = "MIGRATOR")]
async fn send_claims_are_cleared_and_expire(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::RejectRecipient).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Claim Kitchen").await;
    let id: i64 = invoice_url.rsplit('/').next().unwrap().parse().unwrap();
    let claim = |sql: &'static str| {
        let pool = pool.clone();
        async move {
            sqlx::query(sql).bind(id).execute(&pool).await.unwrap();
        }
    };
    let sending_until = || async {
        sqlx::query_scalar::<_, Option<chrono::DateTime<chrono::Utc>>>(
            "SELECT email_sending_until FROM invoices WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap()
    };

    // A failed send clears its claim, so "Try again" works at once.
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::BAD_GATEWAY, "{}", res.body);
    assert!(sending_until().await.is_none(), "failure clears the claim");

    // A live claim (another send in progress) refuses the click.
    claim("UPDATE invoices SET email_sending_until = now() + interval '1 minute' WHERE id = $1")
        .await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::CONFLICT, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_IN_PROGRESS");
    assert!(
        smtp.connections() == 1,
        "nothing was sent for the refused click"
    );

    // An expired claim (a send that died) doesn't block anything.
    claim("UPDATE invoices SET email_sending_until = now() - interval '1 second' WHERE id = $1")
        .await;
    smtp.set_mode(Mode::Accept);
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(sending_until().await.is_none(), "success clears the claim");

    // Right after a success: just sent, not in progress.
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::CONFLICT, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_JUST_SENT");

    // A refusal that comes after the claim (no client email) undoes it.
    sqlx::query("UPDATE invoices SET emailed_at = NULL, client_email = NULL WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.body["code"], "NO_EMAIL", "{}", res.body);
    assert!(
        sending_until().await.is_none(),
        "a rolled-back claim leaves nothing"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn link_flows_hide_mail_server_failures_and_never_echo_the_link(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::RejectRecipient).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    make_account(&pool, "Link Fail Kitchen").await;
    for path in ["/api/auth/request-link", "/api/auth/forgot-password"] {
        let known = post(path, json!({ "email": "link.fail.kitchen@example.com" }))
            .send(&app)
            .await;
        let unknown = post(path, json!({ "email": "nobody@example.com" }))
            .send(&app)
            .await;
        assert_eq!(known.status, StatusCode::OK);
        assert_eq!(known.body, unknown.body, "{path}: same answer either way");
        assert_eq!(known.body, json!({ "sent": true, "email_available": true }));
    }

    // Let the background sends above (two known-account links) finish.
    for _ in 0..50 {
        if smtp.connections() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        smtp.connections(),
        2,
        "one attempt per real-account request"
    );
    assert!(smtp.messages().is_empty(), "all rejected");

    // With the server accepting, only the real account gets mail.
    smtp.set_mode(Mode::Accept);
    let before = smtp.connections();
    post(
        "/api/auth/forgot-password",
        json!({ "email": "nobody@example.com" }),
    )
    .send(&app)
    .await;
    // Mail goes out after the response: allow time for one to (wrongly) start.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(smtp.connections(), before, "no mail for an unknown address");
    post(
        "/api/auth/forgot-password",
        json!({ "email": "link.fail.kitchen@example.com" }),
    )
    .send(&app)
    .await;
    for _ in 0..50 {
        if !smtp.messages().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mail = smtp.messages();
    assert_eq!(mail.len(), 1);
    assert!(
        mail[0].contains("/reset?token="),
        "the link is in the email only"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn captured_mail_is_labelled_captured_not_sent(pool: PgPool) {
    let (app, state) = app_with(pool.clone(), test_config());
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Capture Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["delivery"], "captured");
    assert_eq!(state.outbox.messages().len(), 1);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_slow_mail_server_doesnt_slow_the_link_response_for_real_accounts(pool: PgPool) {
    // Timing must not reveal which addresses have accounts: the email is
    // sent after the response.
    let smtp = FakeSmtp::start(Mode::Silent).await;
    let config = chef_server::config::Config {
        email_timeout: Duration::from_secs(3),
        ..smtp.config(test_config())
    };
    let (app, _) = app_with(pool.clone(), config);
    make_account(&pool, "Slow Link Kitchen").await;
    for email in ["slow.link.kitchen@example.com", "nobody@example.com"] {
        let started = Instant::now();
        let res = post("/api/auth/forgot-password", json!({ "email": email }))
            .send(&app)
            .await;
        assert_eq!(res.status, StatusCode::OK);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{email}: {:?}",
            started.elapsed()
        );
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_bad_business_email_doesnt_block_the_clients_mail(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Typo Kitchen").await;
    // Written directly, like old data from before Settings validated it.
    sqlx::query("UPDATE settings SET email = 'not an address' WHERE account_id = $1")
        .bind(c.id)
        .execute(&pool)
        .await
        .unwrap();
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let mail = smtp.messages();
    assert_eq!(mail.len(), 1);
    assert!(
        !mail[0].contains("Reply-To"),
        "sent without the bad Reply-To"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_refused_smtp_login_reads_as_a_settings_problem(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::AuthFailed).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, _, invoice_url) = chef_with_work(&pool, &app, "Login Kitchen").await;
    let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
    // Not "check the client's address": the server's own login was refused.
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE, "{}", res.body);
    assert_eq!(res.body["code"], "EMAIL_NOT_CONFIGURED");
    assert_unsent_invoice(&c.get(&invoice_url).await.body);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_paid_or_void_invoice_is_never_emailed(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    for status in ["paid", "void"] {
        let (c, _, invoice_url) =
            chef_with_work(&pool, &app, &format!("Closed {status} Kitchen")).await;
        let res = c.put(&invoice_url, json!({ "status": status })).await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        let res = c.post(&format!("{invoice_url}/email"), json!({})).await;
        assert_eq!(res.status, StatusCode::CONFLICT, "{status}: {}", res.body);
        assert_eq!(res.body["code"], "INVOICE_CLOSED");
    }
    assert!(
        smtp.messages().is_empty(),
        "no \"amount due\" mail for a closed invoice"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn a_repeat_send_seconds_later_is_refused_as_accidental(pool: PgPool) {
    // The rehearsal's real mouse clicks 60 ms apart each started a new send
    // once the previous one had finished; the browser guard can't see that.
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Repeat Kitchen").await;
    for (url, what) in [
        (format!("{invoice_url}/email"), "invoice"),
        (format!("{session_url}/email-pdf"), "meal plan"),
    ] {
        let first = c.post(&url, json!({})).await;
        assert_eq!(first.status, StatusCode::OK, "{}", first.body);
        let again = c.post(&url, json!({})).await;
        assert_eq!(again.status, StatusCode::CONFLICT, "{what}: {}", again.body);
        assert_eq!(again.body["code"], "EMAIL_JUST_SENT");
    }
    assert_eq!(smtp.messages().len(), 2, "one message per item");
    // A repeat doesn't record a failure either.
    assert!(c.get(&invoice_url).await.body["email_failed_at"].is_null());
}

/// A chef who closes the tab mid-send: the request is dropped once the mail
/// server has the message (it confirms 400 ms later). The send must still be
/// recorded and its claim cleared; otherwise, once the claim expired, the
/// next click would email the client a second time.
#[sqlx::test(migrator = "MIGRATOR")]
async fn a_send_is_recorded_when_the_browser_disconnects(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::SlowAccept).await;
    let (app, _) = app_with(pool.clone(), smtp.config(test_config()));
    let (c, session_url, invoice_url) = chef_with_work(&pool, &app, "Gone Kitchen").await;
    let intake = post(
        "/api/intake",
        json!({ "slug": "gone-kitchen", "name": "Gone Client",
                "email": "gone.client@example.com", "terms_accepted": true }),
    )
    .send(&app)
    .await;
    assert_eq!(intake.status, StatusCode::CREATED, "{}", intake.body);
    let intake_id = intake.body["id"].as_i64().unwrap();
    // Let the submit's own background mail finish, then step out of the
    // repeat window so a resend is allowed.
    for _ in 0..100 {
        let i = c.get(&format!("/api/intake/{intake_id}")).await.body;
        if i["confirmation_emailed_at"].is_string() && smtp.messages().len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    sqlx::query(
        "UPDATE client_intakes SET confirmation_emailed_at = now() - interval '1 hour' WHERE id = $1",
    )
    .bind(intake_id)
    .execute(&pool)
    .await
    .unwrap();

    let last_id = |url: &str| url.rsplit('/').next().unwrap().parse::<i64>().unwrap();
    for (url, table, sent_col, sending_col, id) in [
        (
            format!("{invoice_url}/email"),
            "invoices",
            "emailed_at",
            "email_sending_until",
            last_id(&invoice_url),
        ),
        (
            format!("{session_url}/email-pdf"),
            "sessions",
            "pdf_emailed_at",
            "pdf_email_sending_until",
            last_id(&session_url),
        ),
        (
            format!("/api/intake/{intake_id}/resend-confirmation"),
            "client_intakes",
            "confirmation_emailed_at",
            "confirmation_sending_until",
            intake_id,
        ),
    ] {
        let before = smtp.messages().len();
        let started = sqlx::query_scalar::<_, Option<chrono::DateTime<chrono::Utc>>>(&format!(
            "SELECT {sent_col} FROM {table} WHERE id = $1"
        ))
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        let mut req = Box::pin(c.post(&url, json!({})));
        tokio::select! {
            r = &mut req => panic!("{url} answered before the message arrived: {} {}", r.status, r.body),
            _ = async {
                while smtp.messages().len() == before {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            } => {}
        }
        drop(req); // the browser is gone

        let mut recorded = false;
        for _ in 0..60 {
            recorded = sqlx::query_scalar::<_, bool>(&format!(
                "SELECT {sent_col} IS DISTINCT FROM $2 AND {sending_col} IS NULL FROM {table} WHERE id = $1"
            ))
            .bind(id)
            .bind(started)
            .fetch_one(&pool)
            .await
            .unwrap();
            if recorded {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            recorded,
            "{url}: the message reached the mail server but the send wasn't recorded (claim left behind)"
        );
        assert_eq!(smtp.messages().len(), before + 1, "{url}");
    }
}
