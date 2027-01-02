// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/utils/accounts.js`: booking slugs, account creation and
//! per-account settings lookups.

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::PgConnection;
use unicode_normalization::UnicodeNormalization;

/// Paths the client app owns; a chef can't claim these as a booking slug.
pub const RESERVED_SLUGS: &[&str] = &[
    "api",
    "admin",
    "login",
    "signup",
    "welcome",
    "onboarding",
    "book",
    "intake",
    "settings",
    "new",
    "forgot",
    "reset",
    "health",
    "assets",
];

/// Port of `slugify()`: lowercase ASCII letters/digits joined by single
/// hyphens, accents stripped, at most 40 characters.
pub fn slugify(value: &str) -> String {
    let mut out = String::new();
    let mut pending_hyphen = false;
    // Same combining-mark range as the JS `/[̀-ͯ]/g` strip.
    for c in value
        .to_lowercase()
        .nfkd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
    {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if pending_hyphen && !out.is_empty() {
                out.push('-');
            }
            pending_hyphen = false;
            out.push(c);
        } else {
            pending_hyphen = true;
        }
    }
    out.truncate(40);
    out.trim_end_matches('-').to_string()
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AccountRow {
    pub id: i64,
    pub email: String,
    pub slug: String,
    pub password_hash: Option<String>,
    pub onboarding_completed_at: Option<DateTime<Utc>>,
}

/// First free slug based on `base`: my-kitchen, my-kitchen-2, my-kitchen-3…
pub async fn unique_slug(conn: &mut PgConnection, base: &str) -> Result<String, sqlx::Error> {
    let mut root = slugify(base);
    if root.is_empty() {
        root = "chef".to_string();
    }
    if RESERVED_SLUGS.contains(&root.as_str()) {
        root = format!("{root}-kitchen");
    }
    for n in 1..10_000 {
        let candidate = if n == 1 {
            root.clone()
        } else {
            format!("{root}-{n}")
        };
        let taken = sqlx::query_scalar!(
            r#"SELECT EXISTS (SELECT 1 FROM accounts WHERE slug = $1) AS "taken!""#,
            candidate
        )
        .fetch_one(&mut *conn)
        .await?;
        if !taken {
            return Ok(candidate);
        }
    }
    Err(sqlx::Error::Protocol(
        "Could not allocate a unique slug".into(),
    ))
}

/// Creates the account and its settings row in one transaction. The caller
/// handles validation and hashing; `conn` should be a fresh transaction.
pub async fn create_account(
    conn: &mut PgConnection,
    email: &str,
    password_hash: Option<&str>,
    business_name: &str,
) -> Result<AccountRow, sqlx::Error> {
    let base = if business_name.is_empty() {
        email.split('@').next().unwrap_or_default()
    } else {
        business_name
    };
    let slug = unique_slug(conn, base).await?;
    let account = sqlx::query_as!(
        AccountRow,
        r#"INSERT INTO accounts (email, password_hash, slug) VALUES ($1, $2, $3)
           RETURNING id, email, slug, password_hash, onboarding_completed_at"#,
        email,
        password_hash,
        slug
    )
    .fetch_one(&mut *conn)
    .await?;
    // settings is under RLS (FORCEd), so name the tenant before inserting.
    sqlx::query("SELECT set_config('app.account_id', $1, true)")
        .bind(account.id.to_string())
        .execute(&mut *conn)
        .await?;
    sqlx::query!(
        "INSERT INTO settings (account_id, business_name, email) VALUES ($1, $2, $3)",
        account.id,
        business_name,
        email
    )
    .execute(&mut *conn)
    .await?;
    Ok(account)
}

pub async fn get_account(
    conn: &mut PgConnection,
    id: i64,
) -> Result<Option<AccountRow>, sqlx::Error> {
    sqlx::query_as!(
        AccountRow,
        "SELECT id, email, slug, password_hash, onboarding_completed_at FROM accounts WHERE id = $1",
        id
    )
    .fetch_optional(conn)
    .await
}

pub async fn find_by_email(
    conn: &mut PgConnection,
    email: &str,
) -> Result<Option<AccountRow>, sqlx::Error> {
    sqlx::query_as!(
        AccountRow,
        "SELECT id, email, slug, password_hash, onboarding_completed_at FROM accounts WHERE lower(email) = lower($1)",
        email
    )
    .fetch_optional(conn)
    .await
}

pub async fn get_account_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<AccountRow>, sqlx::Error> {
    sqlx::query_as!(
        AccountRow,
        "SELECT id, email, slug, password_hash, onboarding_completed_at FROM accounts WHERE slug = $1",
        slug.to_lowercase()
    )
    .fetch_optional(conn)
    .await
}

/// An account's clock: its time zone (`settings.timezone` if Postgres knows
/// it, else UTC) and the current date there.
#[derive(Debug, Clone)]
pub struct LocalClock {
    pub tz: String,
    pub today: NaiveDate,
}

/// The account's [`LocalClock`]. "Today", "this month" and "overdue" use it,
/// so they don't flip at UTC midnight (the evening in the Americas).
pub async fn local_clock(
    conn: &mut PgConnection,
    account_id: i64,
) -> Result<LocalClock, sqlx::Error> {
    let (tz, today): (String, NaiveDate) = sqlx::query_as(
        "SELECT z.tz, (now() AT TIME ZONE z.tz)::date
         FROM (SELECT COALESCE(
                 (SELECT n.name FROM settings st
                  JOIN pg_timezone_names n ON n.name = st.timezone
                  WHERE st.account_id = $1),
                 'UTC') AS tz) z",
    )
    .bind(account_id)
    .fetch_one(conn)
    .await?;
    Ok(LocalClock { tz, today })
}

/// One account's settings row (`SELECT * FROM settings`).
#[derive(Debug, Clone, Default, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export, rename = "SettingsRow")]
pub struct Settings {
    #[ts(type = "number")]
    pub account_id: i64,
    pub business_name: Option<String>,
    pub chef_name: Option<String>,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub website: Option<String>,
    pub location: Option<String>,
    #[ts(type = "number | null")]
    pub default_session_window: Option<Decimal>,
    pub default_serving_size: Option<i32>,
    #[ts(type = "number | null")]
    pub default_service_fee: Option<Decimal>,
    pub logo_base64: Option<String>,
    pub invoice_prefix: Option<String>,
    #[ts(type = "number | null")]
    pub deposit_cents: Option<i64>,
    pub cancellation_hours: Option<i32>,
    pub payment_methods: Option<String>,
    pub booking_terms: Option<String>,
    pub response_time_text: Option<String>,
    #[serde(serialize_with = "crate::serde_util::json_array::serialize")]
    #[ts(type = "string[]")]
    pub service_types: Option<serde_json::Value>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string | null")]
    pub updated_at: Option<DateTime<Utc>>,
    /// Email the client a reminder the day before each session.
    #[serde(serialize_with = "crate::serde_util::bool_as_int::serialize")]
    #[ts(type = "0 | 1")]
    pub remind_client: bool,
    /// Email the chef a prep sheet the day before each session.
    #[serde(serialize_with = "crate::serde_util::bool_as_int::serialize")]
    #[ts(type = "0 | 1")]
    pub remind_chef: bool,
    /// IANA time zone for session times (NULL = UTC).
    pub timezone: Option<String>,
    /// The cake pricing calculator's saved defaults (NULL = never saved);
    /// validated by PUT /api/settings, see `routes::settings::cake_pricing`.
    #[ts(type = "Record<string, unknown> | null")]
    pub cake_pricing: Option<serde_json::Value>,
    /// Dollars per mile for Profit & Loss, by year: `{"2025": 0.7}`. A year
    /// with no entry has no rate (there is no default). Validated by PUT
    /// /api/settings, see `routes::settings::mileage_rates`; read one year's
    /// with [`Settings::mileage_rate_for`].
    #[serde(serialize_with = "crate::serde_util::json_object::serialize")]
    #[ts(type = "Record<string, number>")]
    pub mileage_rates: serde_json::Value,
    /// Home kitchen limits (California MEHKO mode); NULL = never turned on.
    /// Validated by PUT /api/settings, see `routes::home_kitchen::setting`.
    #[serde(serialize_with = "crate::routes::home_kitchen::serialize_setting")]
    #[ts(as = "Option<crate::routes::home_kitchen::HomeKitchenLimits>")]
    pub home_kitchen: Option<serde_json::Value>,
}

impl Settings {
    /// The account's mileage rate for `year`, in dollars per mile (`None` =
    /// not set for that year).
    pub fn mileage_rate_for(&self, year: i32) -> Option<Decimal> {
        crate::serde_util::json_decimal(self.mileage_rates.get(year.to_string())?)
    }
}

/// Port of `getSettings(db, accountId)`: always returns a value (all fields
/// empty if the account has no settings row). Run it on a tenant
/// transaction (`db::begin_tenant`); RLS hides other accounts' rows anyway.
pub async fn get_settings(
    conn: &mut PgConnection,
    account_id: i64,
) -> Result<Settings, sqlx::Error> {
    let row = sqlx::query_as!(
        Settings,
        r#"SELECT account_id, business_name, chef_name, phone, email, website, location,
                  default_session_window, default_serving_size, default_service_fee, logo_base64,
                  invoice_prefix, deposit_cents, cancellation_hours, payment_methods, booking_terms,
                  response_time_text, service_types, updated_at,
                  remind_client, remind_chef, timezone, cake_pricing, mileage_rates,
                  home_kitchen
           FROM settings WHERE account_id = $1"#,
        account_id
    )
    .fetch_optional(conn)
    .await?;
    Ok(row.unwrap_or(Settings {
        account_id,
        ..Settings::default()
    }))
}

/// Deletes every row the account owns (children go with their parents), in
/// foreign-key order. Run it inside the account's tenant
/// ([`crate::db::enter_tenant`]) so RLS limits it to that account.
pub async fn wipe_data(conn: &mut PgConnection, id: i64) -> Result<(), sqlx::Error> {
    for table in [
        "business_expenses",
        "event_quotes",
        "payment_events",
        "invoices",
        "recipe_import_log",
        "client_intakes",
        "sessions",
        "session_templates",
        "recipes",
        "clients",
    ] {
        sqlx::query(&format!("DELETE FROM {table} WHERE account_id = $1"))
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Deletes an account and everything it owns, in one transaction: its data
/// under its own tenant (RLS keeps it to that account), then its settings and
/// the account row as the connecting user (`chef_app` can't delete accounts).
/// An invite it used keeps its record with `used_by_account_id` cleared.
pub async fn delete_account(pool: &sqlx::PgPool, id: i64) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    crate::db::enter_tenant(&mut tx, id).await?;
    wipe_data(&mut tx, id).await?;
    sqlx::query("DELETE FROM settings WHERE account_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("RESET ROLE").execute(&mut *tx).await?;
    // Rate-limit counters keyed to the account (`acct:<id>`).
    sqlx::query("DELETE FROM rate_limit_hits WHERE key = $1")
        .bind(crate::rate_limit::AccountLimits::key(id))
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM accounts WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::slugify;

    #[test]
    fn slugify_matches_node() {
        assert_eq!(slugify("Sunday Suppers"), "sunday-suppers");
        assert_eq!(slugify("  Crème Brûlée & Co. "), "creme-brulee-co");
        assert_eq!(slugify("---"), "");
        assert_eq!(slugify("Onboarding Co"), "onboarding-co");
        assert_eq!(slugify(&"a".repeat(50)).len(), 40);
        // Cut at 40 can leave a trailing hyphen, which is then trimmed.
        assert_eq!(slugify(&format!("{} b", "a".repeat(39))), "a".repeat(39));
    }
}
