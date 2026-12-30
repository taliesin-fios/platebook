// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Home kitchen limits (California MEHKO mode), opt-in per account.
//!
//! GET /api/home-kitchen/summary?date=YYYY-MM-DD&exclude_session=ID
//!
//! The account keeps its own limits in `settings.home_kitchen` (meals a day,
//! meals a week, annual gross sales), set on the Settings page and validated
//! here ([`setting`]). Nothing in the server holds a legal figure: the
//! Settings card offers the year's California figures as a starting point
//! and the chef keeps their county permit's.
//!
//! What counts, as a guide (the app doesn't check legal compliance):
//! - Meals: only sessions the chef marked "Made in my home kitchen"
//!   (`prepared_at_home = true`) count, since the limits cover the chef's
//!   own permitted kitchen and not meals cooked in clients' kitchens. Each
//!   such session that isn't Cancelled counts its `meals_served`, or its
//!   `serving_size` when no meal count was entered, on its session date.
//!   Sessions not marked either way (NULL, e.g. every session from before
//!   the mark existed) don't count; `week_unmarked` says how many there are.
//! - The week is Monday to Sunday, around the given date.
//! - Annual gross sales: the calendar year's revenue exactly as Profit & Loss
//!   counts it (paid invoices' subtotals, cash basis, in the account's time
//!   zone): [`crate::routes::pnl::year_revenue`]. That is all paid work,
//!   including sessions cooked in clients' kitchens; it isn't split.
//!
//! The date defaults to today on the account's clock. `exclude_session`
//! leaves one session out, so a session being edited can add its new meal
//! count to the others without counting itself twice.

use std::collections::HashMap;

use axum::extract::Query;
use axum::routing::get;
use axum::{Json, Router};
use chrono::{Datelike, Duration, NaiveDate};
use rust_decimal::Decimal;
use serde::{Serialize, Serializer};
use serde_json::{Map, Value, json};
use ts_rs::TS;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, DbResult};
use crate::ownership::{Scoped, owned};
use crate::routes::parse_id;
use crate::serde_util::json_decimal;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/summary", get(summary))
}

/// Most meals a session may record.
pub const MAX_MEALS_SERVED: i64 = 1_000;
/// Highest daily meal limit accepted.
pub const MAX_MEALS_PER_DAY: i64 = 1_000;
/// Highest weekly meal limit accepted.
pub const MAX_MEALS_PER_WEEK: i64 = 7_000;
/// Highest annual sales limit accepted, in dollars.
pub const MAX_ANNUAL_SALES: Decimal = Decimal::from_parts(100_000_000, 0, 0, false, 0);

/// `settings.home_kitchen`: whether the limits are on and the chef's limits.
/// A limit is `null` only while the limits are off and it was never set.
#[derive(Debug, Clone, Default, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct HomeKitchenLimits {
    pub enabled: bool,
    pub meals_per_day: Option<i32>,
    pub meals_per_week: Option<i32>,
    /// Annual gross sales limit, in dollars.
    #[ts(type = "number | null")]
    pub annual_sales: Option<Decimal>,
}

impl HomeKitchenLimits {
    /// Reads a stored `settings.home_kitchen` value (validated on write, so
    /// this only has to be forgiving about shape). `None` for a non-object.
    pub fn from_json(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let int = |key: &str| {
            obj.get(key)
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
        };
        Some(HomeKitchenLimits {
            enabled: obj.get("enabled") == Some(&Value::Bool(true)),
            meals_per_day: int("meals_per_day"),
            meals_per_week: int("meals_per_week"),
            annual_sales: obj.get("annual_sales").and_then(json_decimal),
        })
    }
}

/// Serializes `Settings::home_kitchen` as a [`HomeKitchenLimits`] (or null).
pub fn serialize_setting<S: Serializer>(v: &Option<Value>, s: S) -> Result<S::Ok, S::Error> {
    v.as_ref()
        .and_then(HomeKitchenLimits::from_json)
        .serialize(s)
}

/// A whole number from a request body, from `min` to `max`: a JSON integer
/// (or a number with no fraction) or the text of one. `null` or blank text is
/// `Ok(None)`. Anything else, a fraction included, is a 400 naming `field`.
pub fn whole_number(raw: &Value, field: &str, min: i64, max: i64) -> Result<Option<i64>, AppError> {
    let invalid = || {
        AppError::validation(format!(
            "{field} must be a whole number from {min} to {max} (or empty)"
        ))
    };
    let n = match raw {
        Value::Null => return Ok(None),
        Value::String(s) if s.trim().is_empty() => return Ok(None),
        Value::String(s) => {
            let s = s.trim();
            if s.is_empty() || s.len() > 12 || !s.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid());
            }
            s.parse::<i64>().map_err(|_| invalid())?
        }
        Value::Number(n) => match (n.as_i64(), n.as_f64()) {
            (Some(i), _) => i,
            (None, Some(f)) if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e12 => f as i64,
            _ => return Err(invalid()),
        },
        _ => return Err(invalid()),
    };
    if n < min || n > max {
        return Err(invalid());
    }
    Ok(Some(n))
}

/// A yes/no from a request body: `true` / `false` (or 1 / 0), or `null`
/// for "not set" (`Ok(None)`). Anything else is a 400 naming `field`.
pub fn flag(raw: &Value, field: &str) -> Result<Option<bool>, AppError> {
    match raw {
        Value::Null => Ok(None),
        Value::Bool(b) => Ok(Some(*b)),
        Value::Number(n) if n.as_i64() == Some(1) => Ok(Some(true)),
        Value::Number(n) if n.as_i64() == Some(0) => Ok(Some(false)),
        _ => Err(AppError::validation(format!(
            "{field} must be true, false or null"
        ))),
    }
}

/// Validates `home_kitchen` for PUT /api/settings and returns the value to
/// store: `null` clears it (off, nothing kept). An object needs `enabled`
/// (true or false); while it's true all three limits are required. Limits are
/// whole meals from 1 (1 to [`MAX_MEALS_PER_DAY`] a day, 1 to
/// [`MAX_MEALS_PER_WEEK`] a week) and dollars to the cent from 1 to
/// [`MAX_ANNUAL_SALES`]. Unknown keys are dropped; anything else is a 400.
pub fn setting(raw: &Value) -> Result<Option<Value>, AppError> {
    let obj = match raw {
        Value::Null => return Ok(None),
        Value::Object(o) => o,
        _ => return Err(AppError::validation("home_kitchen must be an object")),
    };
    let enabled = match obj.get("enabled") {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) if n.as_i64() == Some(1) => true,
        Some(Value::Number(n)) if n.as_i64() == Some(0) => false,
        _ => {
            return Err(AppError::validation(
                "home_kitchen.enabled must be true or false",
            ));
        }
    };
    let meals_per_day = obj
        .get("meals_per_day")
        .map(|v| whole_number(v, "home_kitchen.meals_per_day", 1, MAX_MEALS_PER_DAY))
        .transpose()?
        .flatten();
    let meals_per_week = obj
        .get("meals_per_week")
        .map(|v| whole_number(v, "home_kitchen.meals_per_week", 1, MAX_MEALS_PER_WEEK))
        .transpose()?
        .flatten();
    let annual_sales = obj
        .get("annual_sales")
        .map(|v| {
            crate::routes::opt_bounded_decimal(
                v,
                "home_kitchen.annual_sales",
                Decimal::ONE,
                MAX_ANNUAL_SALES,
                2,
            )
        })
        .transpose()?
        .flatten();
    if enabled {
        for (key, missing) in [
            ("meals_per_day", meals_per_day.is_none()),
            ("meals_per_week", meals_per_week.is_none()),
            ("annual_sales", annual_sales.is_none()),
        ] {
            if missing {
                return Err(AppError::validation(format!(
                    "home_kitchen.{key} is required while home kitchen limits are on"
                )));
            }
        }
    }
    let mut out = Map::new();
    out.insert("enabled".into(), json!(enabled));
    if let Some(n) = meals_per_day {
        out.insert("meals_per_day".into(), json!(n));
    }
    if let Some(n) = meals_per_week {
        out.insert("meals_per_week".into(), json!(n));
    }
    if let Some(d) = annual_sales {
        out.insert("annual_sales".into(), json!(d));
    }
    Ok(Some(Value::Object(out)))
}

/// The Monday to Sunday week around `date`.
pub fn week_bounds(date: NaiveDate) -> (NaiveDate, NaiveDate) {
    let start = date - Duration::days(i64::from(date.weekday().num_days_from_monday()));
    (start, start + Duration::days(6))
}

/// GET /api/home-kitchen/summary.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct HomeKitchenSummary {
    /// The account has the limits turned on.
    pub enabled: bool,
    /// The saved limits (`null` if never turned on).
    pub limits: Option<HomeKitchenLimits>,
    /// The day counted (today on the account's clock unless asked).
    #[ts(type = "string")]
    pub date: NaiveDate,
    /// Monday of that week.
    #[ts(type = "string")]
    pub week_start: NaiveDate,
    /// Sunday of that week.
    #[ts(type = "string")]
    pub week_end: NaiveDate,
    /// Meals on `date` (sessions marked "Made in my home kitchen", not
    /// Cancelled, less `exclude_session`).
    #[ts(type = "number")]
    pub day_meals: i64,
    /// Meals from `week_start` to `week_end`, the same way.
    #[ts(type = "number")]
    pub week_meals: i64,
    /// Sessions from `week_start` to `week_end` (not Cancelled, less
    /// `exclude_session`) not marked either way, which don't count.
    #[ts(type = "number")]
    pub week_unmarked: i64,
    /// The calendar year of `date`.
    pub year: i32,
    /// That year's revenue as Profit & Loss counts it (year to date for the
    /// current year).
    #[ts(type = "number")]
    pub year_sales: Decimal,
}

async fn summary(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Json<HomeKitchenSummary>> {
    let account = t.account.id;
    let clock = accounts::local_clock(&mut t.tx, account).await?;
    let date = match q.get("date").map(|d| d.trim()).filter(|d| !d.is_empty()) {
        None => clock.today,
        Some(d) => (d.len() == 10)
            .then(|| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            .flatten()
            .filter(|day| (2000..=2100).contains(&day.year()))
            .ok_or_else(|| {
                AppError::validation("date must be a date (YYYY-MM-DD) from 2000 to 2100")
            })?,
    };
    let exclude = match q.get("exclude_session").filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => {
            let id = parse_id(raw).ok_or_else(session_not_found)?;
            if !owned(&mut t.tx, Scoped::Sessions, id, account).await? {
                return Err(session_not_found().into());
            }
            Some(id)
        }
    };
    let (week_start, week_end) = week_bounds(date);
    let (day_meals, week_meals, week_unmarked): (i64, i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(COALESCE(meals_served, serving_size, 0))
                         FILTER (WHERE prepared_at_home AND session_date = $2), 0)::bigint,
                COALESCE(SUM(COALESCE(meals_served, serving_size, 0))
                         FILTER (WHERE prepared_at_home), 0)::bigint,
                COUNT(*) FILTER (WHERE prepared_at_home IS NULL)
         FROM sessions
         WHERE account_id = $1 AND status IS DISTINCT FROM 'Cancelled'
           AND session_date BETWEEN $3 AND $4
           AND ($5::bigint IS NULL OR id <> $5)",
    )
    .bind(account)
    .bind(date)
    .bind(week_start)
    .bind(week_end)
    .bind(exclude)
    .fetch_one(&mut *t.tx)
    .await?;
    let year = date.year();
    let year_sales = crate::routes::pnl::year_revenue(&mut t.tx, account, &clock.tz, year).await?;
    let limits = accounts::get_settings(&mut t.tx, account)
        .await?
        .home_kitchen
        .as_ref()
        .and_then(HomeKitchenLimits::from_json);
    t.tx.commit().await?;
    Ok(Json(HomeKitchenSummary {
        enabled: limits.as_ref().is_some_and(|l| l.enabled),
        limits,
        date,
        week_start,
        week_end,
        day_meals,
        week_meals,
        week_unmarked,
        year,
        year_sales,
    }))
}

fn session_not_found() -> AppError {
    AppError::not_found_msg("Session not found")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn weeks_run_monday_to_sunday() {
        // 2026-12-30 is a Wednesday; the week crosses into 2027.
        assert_eq!(
            week_bounds(d("2026-12-30")),
            (d("2026-12-28"), d("2027-01-03"))
        );
        assert_eq!(
            week_bounds(d("2026-12-28")),
            (d("2026-12-28"), d("2027-01-03")),
            "Monday starts its own week"
        );
        assert_eq!(
            week_bounds(d("2027-01-03")),
            (d("2026-12-28"), d("2027-01-03")),
            "Sunday ends it"
        );
        assert_eq!(
            week_bounds(d("2027-01-04")),
            (d("2027-01-04"), d("2027-01-10"))
        );
    }

    #[test]
    fn whole_numbers_refuse_fractions_and_junk() {
        let ok = |v: Value| whole_number(&v, "n", 0, 1000).unwrap();
        assert_eq!(ok(json!(30)), Some(30));
        assert_eq!(ok(json!(30.0)), Some(30));
        assert_eq!(ok(json!(" 12 ")), Some(12));
        assert_eq!(ok(json!(0)), Some(0));
        assert_eq!(ok(json!(1000)), Some(1000));
        assert_eq!(ok(Value::Null), None);
        assert_eq!(ok(json!("")), None);
        for bad in [
            json!(30.5),
            json!("30.5"),
            json!(-1),
            json!("-1"),
            json!(1001),
            json!("1e2"),
            json!("ten"),
            json!(true),
            json!([3]),
            json!({}),
        ] {
            let err = whole_number(&bad, "n", 0, 1000).expect_err(&bad.to_string());
            assert!(
                err.message.contains("whole number from 0 to 1000"),
                "{}",
                err.message
            );
        }
    }

    #[test]
    fn flags_are_true_false_or_null() {
        assert_eq!(flag(&json!(true), "f").unwrap(), Some(true));
        assert_eq!(flag(&json!(false), "f").unwrap(), Some(false));
        assert_eq!(flag(&json!(1), "f").unwrap(), Some(true));
        assert_eq!(flag(&json!(0), "f").unwrap(), Some(false));
        assert_eq!(flag(&Value::Null, "f").unwrap(), None);
        for bad in [
            json!("yes"),
            json!("true"),
            json!(2),
            json!(0.5),
            json!([]),
            json!({}),
        ] {
            let err = flag(&bad, "f").expect_err(&bad.to_string());
            assert_eq!(err.message, "f must be true, false or null");
        }
    }

    #[test]
    fn setting_keeps_known_keys_and_rounds_money() {
        let v = setting(&json!({
            "enabled": true, "meals_per_day": 30, "meals_per_week": "90",
            "annual_sales": 110442.004, "extra": "dropped"
        }))
        .unwrap()
        .unwrap();
        assert_eq!(
            v,
            json!({ "enabled": true, "meals_per_day": 30, "meals_per_week": 90, "annual_sales": 110442.0 })
        );
        assert_eq!(
            HomeKitchenLimits::from_json(&v),
            Some(HomeKitchenLimits {
                enabled: true,
                meals_per_day: Some(30),
                meals_per_week: Some(90),
                annual_sales: Some(Decimal::from(110_442)),
            })
        );
        // Off keeps whatever limits were sent, and needs none.
        assert_eq!(
            setting(&json!({ "enabled": false, "meals_per_day": 12, "meals_per_week": null }))
                .unwrap()
                .unwrap(),
            json!({ "enabled": false, "meals_per_day": 12 })
        );
        assert_eq!(
            setting(&json!({ "enabled": 0 })).unwrap().unwrap(),
            json!({ "enabled": false })
        );
        assert_eq!(setting(&Value::Null).unwrap(), None);
    }

    #[test]
    fn setting_refuses_bad_limits_and_shapes() {
        let full = |key: &str, v: Value| {
            let mut o = json!({
                "enabled": true, "meals_per_day": 30, "meals_per_week": 90, "annual_sales": 1000
            });
            o[key] = v;
            setting(&o)
        };
        for (key, bad) in [
            ("meals_per_day", json!(0)),
            ("meals_per_day", json!(1001)),
            ("meals_per_day", json!(2.5)),
            ("meals_per_week", json!(7001)),
            ("meals_per_week", json!("lots")),
            ("annual_sales", json!(0)),
            ("annual_sales", json!(-5)),
            ("annual_sales", json!(100_000_000.01)),
            ("annual_sales", json!("$110,442")),
        ] {
            let err = full(key, bad.clone()).expect_err(&format!("{key} {bad}"));
            assert!(
                err.message.contains(&format!("home_kitchen.{key}")),
                "{}",
                err.message
            );
        }
        for key in ["meals_per_day", "meals_per_week", "annual_sales"] {
            let err = full(key, Value::Null).expect_err(key);
            assert!(err.message.contains("is required"), "{}", err.message);
        }
        for bad in [json!([]), json!("on"), json!(true)] {
            assert_eq!(
                setting(&bad).expect_err("shape").message,
                "home_kitchen must be an object"
            );
        }
        for enabled in [json!("yes"), json!(2), Value::Null] {
            let err = setting(&json!({ "enabled": enabled })).expect_err("enabled");
            assert!(
                err.message.contains("home_kitchen.enabled"),
                "{}",
                err.message
            );
        }
        assert!(setting(&json!({})).is_err(), "enabled is required");
    }
}
