// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! `chef-server stats`: per-account activity for the server owner, derived
//! only from timestamps the app already keeps (no tracking, no new tables).
//!
//! - Sessions created: `sessions.created_at`.
//! - Invoices emailed: `invoices.emailed_at`, the last successful send. A
//!   resend moves it, so an invoice counts once, in the window of its latest
//!   send. Invoices marked "sent" by hand without emailing have no send time
//!   and aren't counted.
//! - Grocery lists: `grocery_items` has no timestamp (a list is replaced
//!   whole when regenerated), so this is a current total, not per window: the
//!   sessions that have a saved list now.
//! - Last sign-in: `accounts.last_login_at`, set on sign-up, password or
//!   email-link sign-in and password reset (not while a cookie stays valid).
//!
//! `accounts` has no RLS and is read from the pool; everything else is read
//! inside each account's tenant transaction, like the reminder job does.

use chrono::{DateTime, Duration, Utc};
use sqlx::PgPool;

use crate::db;

pub const USAGE: &str = "\
Usage: chef-server stats

Prints each account's activity over the last 7 and 30 days: sessions
created, invoices emailed, sessions with a saved grocery list (a current
total; lists have no timestamp) and the last sign-in. Read-only. Needs
DATABASE_URL, the same as the server.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountStats {
    pub id: i64,
    pub email: String,
    pub business_name: String,
    pub created_at: DateTime<Utc>,
    pub last_login_at: Option<DateTime<Utc>>,
    pub sessions_7d: i64,
    pub sessions_30d: i64,
    pub invoices_emailed_7d: i64,
    pub invoices_emailed_30d: i64,
    pub grocery_lists: i64,
}

/// id, email, created_at, last_login_at.
type AccountRow = (i64, String, DateTime<Utc>, Option<DateTime<Utc>>);

/// Activity for every account, as of `now` (windows are `(now - N days, now]`).
pub async fn collect(pool: &PgPool, now: DateTime<Utc>) -> Result<Vec<AccountStats>, sqlx::Error> {
    let accounts: Vec<AccountRow> =
        sqlx::query_as("SELECT id, email, created_at, last_login_at FROM accounts ORDER BY id")
            .fetch_all(pool)
            .await?;

    let since_7 = now - Duration::days(7);
    let since_30 = now - Duration::days(30);
    let mut out = Vec::with_capacity(accounts.len());
    for (id, email, created_at, last_login_at) in accounts {
        let mut tx = db::begin_tenant(pool, id).await?;
        let business_name: Option<String> =
            sqlx::query_scalar("SELECT business_name FROM settings WHERE account_id = $1")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten();
        let (sessions_7d, sessions_30d, grocery_lists): (i64, i64, i64) = sqlx::query_as(
            "SELECT
                 COUNT(*) FILTER (WHERE s.created_at > $2 AND s.created_at <= $4),
                 COUNT(*) FILTER (WHERE s.created_at > $3 AND s.created_at <= $4),
                 COUNT(*) FILTER (WHERE EXISTS
                     (SELECT 1 FROM grocery_items g WHERE g.session_id = s.id))
             FROM sessions s WHERE s.account_id = $1",
        )
        .bind(id)
        .bind(since_7)
        .bind(since_30)
        .bind(now)
        .fetch_one(&mut *tx)
        .await?;
        let (invoices_emailed_7d, invoices_emailed_30d): (i64, i64) = sqlx::query_as(
            "SELECT
                 COUNT(*) FILTER (WHERE emailed_at > $2 AND emailed_at <= $4),
                 COUNT(*) FILTER (WHERE emailed_at > $3 AND emailed_at <= $4)
             FROM invoices WHERE account_id = $1",
        )
        .bind(id)
        .bind(since_7)
        .bind(since_30)
        .bind(now)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        out.push(AccountStats {
            id,
            email,
            business_name: business_name.unwrap_or_default(),
            created_at,
            last_login_at,
            sessions_7d,
            sessions_30d,
            invoices_emailed_7d,
            invoices_emailed_30d,
            grocery_lists,
        });
    }
    Ok(out)
}

/// A plain-text table, one row per account.
pub fn render(rows: &[AccountStats]) -> String {
    if rows.is_empty() {
        return "No accounts yet.".to_string();
    }
    let header = [
        "ID",
        "Account",
        "Signed up",
        "Last sign-in",
        "Sessions 7d/30d",
        "Invoices emailed 7d/30d",
        "Grocery lists",
    ]
    .map(String::from);
    let mut table = vec![header];
    for r in rows {
        let mut name = if r.business_name.is_empty() {
            r.email.clone()
        } else {
            format!("{} <{}>", r.business_name, r.email)
        };
        if r.email == crate::demo::DEMO_EMAIL {
            name.push_str(" (demo)");
        }
        table.push([
            r.id.to_string(),
            name,
            r.created_at.format("%Y-%m-%d").to_string(),
            r.last_login_at
                .map(|t| t.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_else(|| "never".into()),
            format!("{}/{}", r.sessions_7d, r.sessions_30d),
            format!("{}/{}", r.invoices_emailed_7d, r.invoices_emailed_30d),
            r.grocery_lists.to_string(),
        ]);
    }
    let widths: Vec<usize> = (0..7)
        .map(|c| {
            table
                .iter()
                .map(|row| row[c].chars().count())
                .max()
                .unwrap_or(0)
        })
        .collect();
    let mut out: Vec<String> = table
        .iter()
        .map(|row| {
            row.iter()
                .zip(&widths)
                .map(|(cell, w)| format!("{cell:<w$}"))
                .collect::<Vec<_>>()
                .join("  ")
                .trim_end()
                .to_string()
        })
        .collect();
    out.push(String::new());
    out.push(
        "Times are UTC. Grocery lists: sessions with a saved list now (lists have no timestamp)."
            .to_string(),
    );
    out.join("\n")
}

/// `chef-server stats [--help]`.
pub async fn run_cli(pool: &PgPool, args: &[String]) -> Result<String, String> {
    match args.first().map(String::as_str) {
        None => {}
        Some("-h" | "--help" | "help") => return Ok(USAGE.to_string()),
        Some(other) => return Err(format!("unknown option {other}\n\n{USAGE}")),
    }
    let rows = collect(pool, Utc::now()).await.map_err(|e| e.to_string())?;
    Ok(render(&rows))
}
