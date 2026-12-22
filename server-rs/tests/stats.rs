// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! `chef-server stats`: per-account counts over the last 7 and 30 days, read
//! from existing timestamps, kept apart per account.

mod common;

use chef_server::db;
use chef_server::stats::{self, AccountStats};
use chrono::{DateTime, Duration, TimeZone, Utc};
use common::make_account;
use sqlx::PgPool;

fn now() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 6, 15, 12, 0, 0).unwrap()
}

/// Inserts a client, then one session per `created_ago` (days before `now()`,
/// fractional allowed); the first `with_grocery` sessions get a grocery list.
/// Then one invoice per `emailed_ago` (None: never emailed).
async fn seed(
    pool: &PgPool,
    account_id: i64,
    created_ago: &[f64],
    with_grocery: usize,
    emailed_ago: &[Option<f64>],
) {
    let ago = |d: f64| now() - Duration::minutes((d * 24.0 * 60.0) as i64);
    let mut tx = db::begin_tenant(pool, account_id).await.unwrap();
    let client_id: i64 = sqlx::query_scalar(
        "INSERT INTO clients (account_id, name) VALUES ($1, 'Test Client') RETURNING id",
    )
    .bind(account_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    for (i, d) in created_ago.iter().enumerate() {
        let session_id: i64 = sqlx::query_scalar(
            "INSERT INTO sessions (account_id, client_id, created_at) VALUES ($1, $2, $3)
             RETURNING id",
        )
        .bind(account_id)
        .bind(client_id)
        .bind(ago(*d))
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        if i < with_grocery {
            // Two items: a list counts once, however long it is.
            for name in ["onion", "garlic"] {
                sqlx::query(
                    "INSERT INTO grocery_items (session_id, ingredient_name) VALUES ($1, $2)",
                )
                .bind(session_id)
                .bind(name)
                .execute(&mut *tx)
                .await
                .unwrap();
            }
        }
    }
    for (i, d) in emailed_ago.iter().enumerate() {
        sqlx::query(
            "INSERT INTO invoices (account_id, client_id, invoice_number, status, emailed_at)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(account_id)
        .bind(client_id)
        .bind(format!("INV-{i}"))
        .bind(if d.is_some() { "sent" } else { "draft" })
        .bind(d.map(ago))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

#[sqlx::test(migrations = "./migrations")]
async fn counts_per_account_for_7_and_30_days(pool: PgPool) {
    let (a, _) = make_account(&pool, "Alpha Kitchen").await;
    let (b, _) = make_account(&pool, "Beta Bistro").await;
    let (quiet, _) = make_account(&pool, "Quiet Cook").await;

    // Alpha: sessions 1d, 6.9d (both 7d), exactly 7d and 29d (30d only), 31d
    // (neither) and one "in the future" relative to `now` (neither).
    seed(
        &pool,
        a,
        &[1.0, 6.9, 7.0, 29.0, 31.0, -1.0],
        3,
        &[Some(2.0), Some(10.0), Some(45.0), None],
    )
    .await;
    // Beta: different numbers, so a leak between accounts would show.
    seed(
        &pool,
        b,
        &[0.5, 20.0],
        0,
        &[Some(3.0), Some(4.0), Some(5.0)],
    )
    .await;

    let last_login = now() - Duration::hours(5);
    sqlx::query("UPDATE accounts SET last_login_at = $1 WHERE id = $2")
        .bind(last_login)
        .bind(a)
        .execute(&pool)
        .await
        .unwrap();

    let rows = stats::collect(&pool, now()).await.unwrap();
    let by_id = |id: i64| -> &AccountStats { rows.iter().find(|r| r.id == id).unwrap() };
    assert_eq!(rows.len(), 3);

    let ra = by_id(a);
    assert_eq!(ra.business_name, "Alpha Kitchen");
    assert_eq!((ra.sessions_7d, ra.sessions_30d), (2, 4));
    assert_eq!((ra.invoices_emailed_7d, ra.invoices_emailed_30d), (1, 2));
    assert_eq!(ra.grocery_lists, 3);
    assert_eq!(ra.last_login_at, Some(last_login));

    let rb = by_id(b);
    assert_eq!((rb.sessions_7d, rb.sessions_30d), (1, 2));
    assert_eq!((rb.invoices_emailed_7d, rb.invoices_emailed_30d), (3, 3));
    assert_eq!(rb.grocery_lists, 0);
    assert_eq!(rb.last_login_at, None);

    let rq = by_id(quiet);
    assert_eq!(
        (
            rq.sessions_7d,
            rq.sessions_30d,
            rq.invoices_emailed_7d,
            rq.grocery_lists
        ),
        (0, 0, 0, 0)
    );

    let text = stats::render(&rows);
    let line = |name: &str| text.lines().find(|l| l.contains(name)).unwrap().to_string();
    let alpha = line("Alpha Kitchen");
    assert!(alpha.contains("2/4") && alpha.contains("1/2"), "{alpha}");
    assert!(alpha.contains(&last_login.format("%Y-%m-%d %H:%M").to_string()));
    let beta = line("Beta Bistro");
    assert!(
        beta.contains("1/2") && beta.contains("3/3") && beta.contains("never"),
        "{beta}"
    );
}

#[sqlx::test(migrations = "./migrations")]
async fn cli_handles_no_accounts_and_bad_options(pool: PgPool) {
    assert_eq!(
        stats::run_cli(&pool, &[]).await.unwrap(),
        "No accounts yet."
    );
    assert!(
        stats::run_cli(&pool, &["--help".into()])
            .await
            .unwrap()
            .starts_with("Usage")
    );
    let err = stats::run_cli(&pool, &["--days".into()]).await.unwrap_err();
    assert!(err.starts_with("unknown option --days"), "{err}");
}
