// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Other business expenses (`business_expenses`): what a chef spends to run
//! the business apart from ingredients, materials and mileage.
//!
//! GET    /api/costs/expenses?year=YYYY&from_month=M&to_month=M — the period's
//!                               expenses, newest first (default: this year)
//! POST   /api/costs/expenses    — add one
//! PUT    /api/costs/expenses/:id — replace it
//! DELETE /api/costs/expenses/:id — remove it
//!
//! Profit & Loss takes them off net profit in the month of `expense_date`
//! ([`crate::routes::pnl::EXPENSE_IN_PERIOD`]), counting only those dated on
//! or before today in the account's time zone, like sessions; the accountant
//! export lists the same ones. An expense dated later is kept and listed
//! (`counted: false`) and counts once its date comes.

use std::collections::HashMap;

use axum::extract::{Path, Query};
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Datelike, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use ts_rs::TS;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, DbResult};
use crate::money;
use crate::ownership::{Scoped, owned};
use crate::routes::accountant::period_param;
use crate::routes::costs::one_line;
use crate::routes::sessions::body_date;
use crate::routes::{JsonBody, body_id, parse_id};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/expenses", get(list).post(create))
        .route("/expenses/{id}", put(update).delete(remove))
}

/// `business_expenses.category`: a short fixed list. The labels are the
/// app's own; they don't promise to match any tax form's lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(export, rename_all = "snake_case")]
pub enum BusinessExpenseCategory {
    Equipment,
    Supplies,
    PermitsLicenses,
    Insurance,
    Marketing,
    Software,
    Vehicle,
    Other,
}

impl BusinessExpenseCategory {
    pub const ALL: [Self; 8] = [
        Self::Equipment,
        Self::Supplies,
        Self::PermitsLicenses,
        Self::Insurance,
        Self::Marketing,
        Self::Software,
        Self::Vehicle,
        Self::Other,
    ];

    /// The stored key.
    pub fn key(self) -> &'static str {
        match self {
            Self::Equipment => "equipment",
            Self::Supplies => "supplies",
            Self::PermitsLicenses => "permits_licenses",
            Self::Insurance => "insurance",
            Self::Marketing => "marketing",
            Self::Software => "software",
            Self::Vehicle => "vehicle",
            Self::Other => "other",
        }
    }

    /// What the exports and the page call it.
    pub fn label(self) -> &'static str {
        match self {
            Self::Equipment => "Equipment",
            Self::Supplies => "Supplies",
            Self::PermitsLicenses => "Permits & licenses",
            Self::Insurance => "Insurance",
            Self::Marketing => "Marketing",
            Self::Software => "Software",
            Self::Vehicle => "Vehicle (other than mileage)",
            Self::Other => "Other",
        }
    }

    pub fn parse(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.key() == key)
    }
}

/// Longest description, in characters.
pub const MAX_DESCRIPTION_LEN: usize = 200;
/// Largest amount of one expense, in dollars.
pub const MAX_AMOUNT: i64 = 1_000_000;

/// One expense: GET /api/costs/expenses rows and every write.
#[derive(Debug, Serialize, FromRow, TS)]
#[ts(export)]
pub struct BusinessExpense {
    #[ts(type = "number")]
    pub id: i64,
    #[ts(type = "string")]
    pub expense_date: NaiveDate,
    #[ts(as = "BusinessExpenseCategory")]
    pub category: String,
    /// One line; may be empty.
    pub description: String,
    #[ts(type = "number")]
    pub amount_cents: i64,
    #[ts(type = "number | null")]
    pub client_id: Option<i64>,
    pub client_name: Option<String>,
    /// Dated on or before today (the account's date), so Profit & Loss and
    /// the accountant export count it. A later date counts once it comes.
    pub counted: bool,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "crate::serde_util::ts::serialize")]
    #[ts(type = "string")]
    pub updated_at: Option<DateTime<Utc>>,
}

/// DELETE /api/costs/expenses/:id.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct BusinessExpenseDeleteResponse {
    #[ts(type = "true")]
    pub success: bool,
}

/// `$1` the account, `$2` the account's today.
const SELECT_EXPENSE: &str =
    "SELECT e.id, e.expense_date, e.category, e.description, e.amount_cents,
        e.client_id, c.name AS client_name, (e.expense_date <= $2) AS counted,
        e.created_at, e.updated_at
   FROM business_expenses e
   LEFT JOIN clients c ON c.id = e.client_id AND c.account_id = e.account_id
  WHERE e.account_id = $1";

fn not_found() -> AppError {
    AppError::not_found_msg("Expense not found")
}

async fn load(
    conn: &mut PgConnection,
    account: i64,
    today: NaiveDate,
    id: i64,
) -> Result<BusinessExpense, AppError> {
    sqlx::query_as::<_, BusinessExpense>(&format!("{SELECT_EXPENSE} AND e.id = $3"))
        .bind(account)
        .bind(today)
        .bind(id)
        .fetch_optional(conn)
        .await?
        .ok_or_else(not_found)
}

/// The expense `raw_id` of the account, or 404.
async fn guard(t: &mut Tenant, raw_id: &str) -> Result<i64, AppError> {
    let id = parse_id(raw_id).ok_or_else(not_found)?;
    let mine: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM business_expenses WHERE id = $1 AND account_id = $2)",
    )
    .bind(id)
    .bind(t.account.id)
    .fetch_one(&mut *t.tx)
    .await?;
    if mine { Ok(id) } else { Err(not_found()) }
}

/// The fields of a request body, checked.
#[derive(Debug, PartialEq)]
pub struct ExpenseFields {
    pub expense_date: NaiveDate,
    pub category: BusinessExpenseCategory,
    pub description: String,
    pub amount_cents: i64,
    pub client_id: Option<i64>,
}

/// Reads and checks a body's fields, all but the client's ownership:
/// `expense_date` (YYYY-MM-DD, years 2000 to 2100), `category` (a key),
/// `description` (optional text, made one line), `amount` (dollars, from
/// $0.01 to [`MAX_AMOUNT`], to the cent) and `client_id` (optional).
pub fn parse_fields(body: &JsonBody) -> Result<ExpenseFields, AppError> {
    let expense_date = body_date(body, "expense_date")?
        .ok_or_else(|| AppError::validation("expense_date is required"))?;
    if !(2000..=2100).contains(&expense_date.year()) {
        return Err(AppError::validation(
            "expense_date must be in a year from 2000 to 2100",
        ));
    }
    let category_keys = || {
        BusinessExpenseCategory::ALL
            .map(BusinessExpenseCategory::key)
            .join(", ")
    };
    let category = match body.get("category") {
        Some(Value::String(s)) => BusinessExpenseCategory::parse(s.trim()),
        _ => None,
    }
    .ok_or_else(|| AppError::validation(format!("category must be one of: {}", category_keys())))?;
    let description = match body.get("description") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            let line = one_line(s);
            if line.chars().count() > MAX_DESCRIPTION_LEN {
                return Err(AppError::validation(format!(
                    "description can be at most {MAX_DESCRIPTION_LEN} characters"
                )));
            }
            line
        }
        Some(_) => return Err(AppError::validation("description must be text")),
    };
    let amount = crate::routes::opt_bounded_decimal(
        body.get("amount").unwrap_or(&Value::Null),
        "amount",
        Decimal::new(1, 2),
        Decimal::from(MAX_AMOUNT),
        2,
    )?
    .ok_or_else(|| AppError::validation("amount is required"))?;
    let client_id = match body.get("client_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        v => Some(body_id(v).ok_or_else(|| AppError::validation("Client not found"))?),
    };
    Ok(ExpenseFields {
        expense_date,
        category,
        description,
        amount_cents: money::to_cents(amount),
        client_id,
    })
}

/// [`parse_fields`], then the client must be the account's.
async fn read_fields(t: &mut Tenant, body: &JsonBody) -> Result<ExpenseFields, AppError> {
    let f = parse_fields(body)?;
    if let Some(c) = f.client_id
        && !owned(&mut t.tx, Scoped::Clients, c, t.account.id).await?
    {
        return Err(AppError::validation("Client not found"));
    }
    Ok(f)
}

async fn list(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Json<Vec<BusinessExpense>>> {
    let clock = accounts::local_clock(&mut t.tx, t.account.id).await?;
    let p = period_param(&q, clock.today.year())?;
    let (end_year, end_month) = if p.to_month == 12 {
        (p.year + 1, 1)
    } else {
        (p.year, p.to_month + 1)
    };
    let rows = sqlx::query_as::<_, BusinessExpense>(&format!(
        "{SELECT_EXPENSE}
           AND e.expense_date >= make_date($3, $4, 1)
           AND e.expense_date < make_date($5, $6, 1)
         ORDER BY e.expense_date DESC, e.id DESC"
    ))
    .bind(t.account.id)
    .bind(clock.today)
    .bind(p.year)
    .bind(p.from_month)
    .bind(end_year)
    .bind(end_month)
    .fetch_all(&mut *t.tx)
    .await?;
    t.tx.commit().await?;
    Ok(Json(rows))
}

async fn create(mut t: Tenant, body: JsonBody) -> DbResult<(StatusCode, Json<BusinessExpense>)> {
    let f = read_fields(&mut t, &body).await?;
    let account = t.account.id;
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO business_expenses
           (account_id, expense_date, category, description, amount_cents, client_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    )
    .bind(account)
    .bind(f.expense_date)
    .bind(f.category.key())
    .bind(&f.description)
    .bind(f.amount_cents)
    .bind(f.client_id)
    .fetch_one(&mut *t.tx)
    .await?;
    let today = accounts::local_clock(&mut t.tx, account).await?.today;
    let expense = load(&mut t.tx, account, today, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(expense)))
}

async fn update(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> DbResult<Json<BusinessExpense>> {
    let id = guard(&mut t, &raw_id).await?;
    let f = read_fields(&mut t, &body).await?;
    let account = t.account.id;
    sqlx::query(
        "UPDATE business_expenses
            SET expense_date = $3, category = $4, description = $5, amount_cents = $6,
                client_id = $7, updated_at = now()
          WHERE id = $1 AND account_id = $2",
    )
    .bind(id)
    .bind(account)
    .bind(f.expense_date)
    .bind(f.category.key())
    .bind(&f.description)
    .bind(f.amount_cents)
    .bind(f.client_id)
    .execute(&mut *t.tx)
    .await?;
    let today = accounts::local_clock(&mut t.tx, account).await?.today;
    let expense = load(&mut t.tx, account, today, id).await?;
    t.tx.commit().await?;
    Ok(Json(expense))
}

async fn remove(
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<Json<BusinessExpenseDeleteResponse>> {
    let id = guard(&mut t, &raw_id).await?;
    sqlx::query("DELETE FROM business_expenses WHERE id = $1 AND account_id = $2")
        .bind(id)
        .bind(t.account.id)
        .execute(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(BusinessExpenseDeleteResponse { success: true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(v: Value) -> JsonBody {
        JsonBody(v.as_object().unwrap().clone())
    }

    fn ok(v: Value) -> ExpenseFields {
        parse_fields(&body(v.clone())).unwrap_or_else(|e| panic!("{v}: {}", e.message))
    }

    fn refused(v: Value) -> String {
        parse_fields(&body(v.clone()))
            .map(|f| panic!("{v} should be refused, got {f:?}"))
            .unwrap_err()
            .message
    }

    #[test]
    fn categories_round_trip_and_have_labels() {
        for c in BusinessExpenseCategory::ALL {
            assert_eq!(BusinessExpenseCategory::parse(c.key()), Some(c));
            assert!(!c.label().is_empty());
        }
        assert_eq!(BusinessExpenseCategory::parse("Equipment"), None);
        assert_eq!(BusinessExpenseCategory::parse("food"), None);
    }

    #[test]
    fn a_full_body_is_read_in_cents_on_one_line() {
        assert_eq!(
            ok(
                json!({ "expense_date": "2025-03-10", "category": "insurance",
                       "description": "  Liability\r\ncover\tfor\u{0}2025 ",
                       "amount": "129.995", "client_id": 7 })
            ),
            ExpenseFields {
                expense_date: NaiveDate::from_ymd_opt(2025, 3, 10).unwrap(),
                category: BusinessExpenseCategory::Insurance,
                description: "Liability cover for 2025".into(),
                amount_cents: 13000,
                client_id: Some(7),
            }
        );
        let f = ok(
            json!({ "expense_date": "2025-03-10", "category": "other", "amount": 0.01,
                           "client_id": "" }),
        );
        assert_eq!((f.amount_cents, f.client_id), (1, None));
        assert_eq!(f.description, "");
        let max = ok(json!({ "expense_date": "2100-12-31", "category": "vehicle",
                             "amount": MAX_AMOUNT }));
        assert_eq!(max.amount_cents, MAX_AMOUNT * 100);
    }

    #[test]
    fn bad_fields_are_refused_by_name() {
        let good = json!({ "expense_date": "2025-03-10", "category": "software", "amount": 10 });
        let with = |k: &str, v: Value| {
            let mut b = good.clone();
            b[k] = v;
            b
        };
        let without = |k: &str| {
            let mut b = good.clone();
            b.as_object_mut().unwrap().remove(k);
            b
        };
        assert!(refused(without("expense_date")).contains("expense_date"));
        assert!(refused(with("expense_date", json!("10/03/2025"))).contains("expense_date"));
        assert!(refused(with("expense_date", json!("1999-12-31"))).contains("expense_date"));
        assert!(refused(without("category")).contains("category must be one of"));
        assert!(refused(with("category", json!("Food"))).contains("category"));
        assert!(refused(with("category", json!(3))).contains("category"));
        assert!(refused(without("amount")).contains("amount is required"));
        for bad in [
            json!(0),
            json!("0.004"),
            json!(-5),
            json!(MAX_AMOUNT + 1),
            json!("12 dollars"),
            json!(true),
        ] {
            assert!(
                refused(with("amount", bad.clone())).contains("amount"),
                "{bad}"
            );
        }
        assert!(refused(with("description", json!(12))).contains("description"));
        assert!(
            refused(with(
                "description",
                json!("x".repeat(MAX_DESCRIPTION_LEN + 1))
            ))
            .contains("at most")
        );
        assert!(refused(with("client_id", json!("abc"))).contains("Client"));
    }
}
