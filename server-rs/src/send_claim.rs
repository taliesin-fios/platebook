// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! One send at a time per invoice, meal plan or booking confirmation.
//!
//! A send is claimed with one conditional `UPDATE` on the row (migration
//! 0013): it sets `*_sending_until` only when no other send holds the row and
//! none succeeded in the last [`email::RESEND_WINDOW_SECS`]. Two requests that
//! arrive together serialize on the row lock, so exactly one wins; the other
//! is told the message is being sent (or was just sent). No connection is held
//! during the send, and it works across server instances.
//!
//! Recording the outcome clears the claim ([`Target::clear_sql`]). A claim left
//! behind (the server stopped mid-send, the request was dropped) expires after
//! [`claim_secs`] (about 100 seconds with the default 20 s `EMAIL_TIMEOUT_SECS`);
//! until then a new send of that row is refused with `EMAIL_IN_PROGRESS`.

use axum::http::StatusCode;
use sqlx::PgConnection;

use crate::config::Config;
use crate::email;
use crate::error::AppError;

/// The rows that can be claimed, with their columns. All `'static` SQL
/// identifiers, never user input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Invoice,
    MealPlan,
    Confirmation,
}

impl Target {
    fn table(self) -> &'static str {
        match self {
            Target::Invoice => "invoices",
            Target::MealPlan => "sessions",
            Target::Confirmation => "client_intakes",
        }
    }
    fn sent_col(self) -> &'static str {
        match self {
            Target::Invoice => "emailed_at",
            Target::MealPlan => "pdf_emailed_at",
            Target::Confirmation => "confirmation_emailed_at",
        }
    }
    /// The claim column (migration 0013).
    pub fn sending_col(self) -> &'static str {
        match self {
            Target::Invoice => "email_sending_until",
            Target::MealPlan => "pdf_email_sending_until",
            Target::Confirmation => "confirmation_sending_until",
        }
    }
    /// What the chef calls it, for messages.
    fn what(self) -> &'static str {
        match self {
            Target::Invoice => "invoice",
            Target::MealPlan => "meal plan",
            Target::Confirmation => "confirmation",
        }
    }
}

/// Why a claim was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// A send of this row succeeded within the repeat window.
    JustSent,
    /// Another request is sending it right now.
    InProgress,
}

impl Refused {
    pub fn to_app_error(self, target: Target) -> AppError {
        match self {
            Refused::JustSent => email::just_sent(target.what()),
            Refused::InProgress => AppError::new(
                StatusCode::CONFLICT,
                "EMAIL_IN_PROGRESS",
                format!(
                    "This {} is being sent right now, so it wasn't sent again. Check in a minute whether it went through; if the send was cut off, you can try again after about two minutes.",
                    target.what()
                ),
            ),
        }
    }
}

/// How long a claim lasts: longer than the slowest send (two SMTP or API
/// attempts plus the retry pause), plus a minute for rendering.
pub fn claim_secs(config: &Config) -> f64 {
    2.0 * config.email_timeout.as_secs_f64() + email::RETRY_DELAY.as_secs_f64() + 60.0
}

/// Claims `id` (owned by `account_id`) for one send, in the caller's
/// transaction: the claim is visible to others once that transaction commits,
/// and undone if it rolls back. Commit before sending.
pub async fn claim(
    conn: &mut PgConnection,
    config: &Config,
    target: Target,
    id: i64,
    account_id: i64,
) -> Result<Result<(), Refused>, sqlx::Error> {
    let (table, sent, sending) = (target.table(), target.sent_col(), target.sending_col());
    let claimed = sqlx::query(&format!(
        "UPDATE {table} SET {sending} = now() + make_interval(secs => $4)
          WHERE id = $1 AND account_id = $2
            AND ({sending} IS NULL OR {sending} <= now())
            AND NOT COALESCE({sent} > now() - make_interval(secs => $3), false)"
    ))
    .bind(id)
    .bind(account_id)
    .bind(email::RESEND_WINDOW_SECS)
    .bind(claim_secs(config))
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if claimed == 1 {
        return Ok(Ok(()));
    }
    let just_sent: Option<bool> = sqlx::query_scalar(&format!(
        "SELECT COALESCE({sent} > now() - make_interval(secs => $3), false)
           FROM {table} WHERE id = $1 AND account_id = $2"
    ))
    .bind(id)
    .bind(account_id)
    .bind(email::RESEND_WINDOW_SECS)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(Err(if just_sent == Some(true) {
        Refused::JustSent
    } else {
        Refused::InProgress
    }))
}

/// Runs a claimed send (render, send, record the outcome) as a task of its
/// own and waits for it. A request future is dropped when the browser
/// disconnects; if the send ran inside it, a message the mail server had
/// already taken would be left unrecorded, and once the claim expired the
/// next click would email it again. A spawned task finishes either way.
pub async fn run_to_completion<T, F>(send: F) -> Result<T, AppError>
where
    F: std::future::Future<Output = Result<T, AppError>> + Send + 'static,
    T: Send + 'static,
{
    tokio::spawn(send).await.map_err(AppError::internal)?
}

/// Gives up a claim without recording an outcome (rendering failed before
/// anything was sent).
pub async fn release(
    pool: &sqlx::PgPool,
    target: Target,
    id: i64,
    account_id: i64,
) -> Result<(), sqlx::Error> {
    let mut tx = crate::db::begin_tenant(pool, account_id).await?;
    sqlx::query(&format!(
        "UPDATE {} SET {} = NULL WHERE id = $1 AND account_id = $2",
        target.table(),
        target.sending_col()
    ))
    .bind(id)
    .bind(account_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_outlasts_the_slowest_send() {
        let config = Config::for_tests("t");
        let slowest = 2.0 * config.email_timeout.as_secs_f64() + email::RETRY_DELAY.as_secs_f64();
        assert!(claim_secs(&config) > slowest + 30.0);
    }
}
