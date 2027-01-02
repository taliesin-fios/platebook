// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Profit and loss by month, for tax time.
//!
//! GET /api/costs/pnl?year=YYYY            — 12 monthly rows plus year totals
//! GET /api/costs/pnl/export-csv?year=YYYY — the same as CSV (shares the CSV export limit)
//!
//! Cash basis: revenue is the subtotal of invoices marked paid, in the month
//! of `paid_at` in the account's time zone. Sales tax collected is shown apart
//! and is not income. Ingredient costs are those of non-cancelled sessions
//! dated on or before today, by session date, plus the materials cost of paid
//! invoices that have no session (cake orders), in the month they were paid.
//! An invoice with a session never adds its own: that session's cost already
//! counts. Booking deposits are a memo
//! line, not part of the totals: a chef may already have put one on an invoice.
//!
//! Mileage: the same sessions' round-trip miles, by session date, at the
//! account's mileage rate for the report's year (`settings.mileage_rates`),
//! rounded to cents per session. With no rate for the year its miles count
//! at $0 and are reported apart so the chef can set one. `net` is before
//! mileage; `net_after_mileage` also takes off mileage.
//!
//! Other business expenses (`business_expenses`: equipment, insurance,
//! software and the like) count in the month of their date, once that date
//! is on or before today, like sessions ([`EXPENSE_IN_PERIOD`]). `net` takes
//! them off: it is revenue less ingredient costs and other expenses, so with
//! none recorded it is what it always was.

use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::Datelike;
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::{FromRow, PgConnection};
use ts_rs::TS;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, DbResult};
use crate::money;
use crate::rate_limit::AccountLimits;
use crate::routes::costs::{csv_quote, js_num};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/pnl", get(report))
        .route("/pnl/export-csv", get(export_csv))
}

/// One month of GET /api/costs/pnl.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct PnlMonth {
    /// 1–12.
    #[ts(type = "number")]
    pub month: i32,
    #[ts(type = "number")]
    pub revenue: Decimal,
    #[ts(type = "number")]
    pub sales_tax: Decimal,
    /// Sessions' ingredient costs plus the materials of paid invoices without a session.
    #[ts(type = "number")]
    pub ingredient_costs: Decimal,
    /// Revenue less ingredient costs and other expenses (before mileage).
    #[ts(type = "number")]
    pub net: Decimal,
    #[ts(type = "number")]
    pub invoices_paid: i64,
    #[ts(type = "number")]
    pub sessions: i64,
    /// Round-trip miles of the month's sessions.
    #[ts(type = "number")]
    pub miles: Decimal,
    /// Those miles at the year's rate, in dollars.
    #[ts(type = "number")]
    pub mileage: Decimal,
    /// Miles counted at $0 in `mileage` because the year has no rate.
    #[ts(type = "number")]
    pub miles_without_rate: Decimal,
    /// `net` less `mileage`.
    #[ts(type = "number")]
    pub net_after_mileage: Decimal,
    /// Other business expenses dated in the month (`business_expenses`).
    #[ts(type = "number")]
    pub other_expenses: Decimal,
}

impl PnlMonth {
    fn empty(month: i32) -> Self {
        PnlMonth {
            month,
            revenue: Decimal::ZERO,
            sales_tax: Decimal::ZERO,
            ingredient_costs: Decimal::ZERO,
            net: Decimal::ZERO,
            invoices_paid: 0,
            sessions: 0,
            miles: Decimal::ZERO,
            mileage: Decimal::ZERO,
            miles_without_rate: Decimal::ZERO,
            net_after_mileage: Decimal::ZERO,
            other_expenses: Decimal::ZERO,
        }
    }
}

/// GET /api/costs/pnl.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct PnlReport {
    #[ts(type = "number")]
    pub year: i32,
    pub months: Vec<PnlMonth>,
    pub totals: PnlMonth,
    /// Booking deposits received in the year. Not in the totals.
    #[ts(type = "number")]
    pub deposits_received: Decimal,
    /// The account's mileage rate for this year in dollars per mile (`null`
    /// = not set for the year; its miles then count at $0).
    #[ts(type = "number | null")]
    pub year_mileage_rate: Option<Decimal>,
}

#[derive(FromRow)]
struct RevenueRow {
    month: i32,
    revenue: Decimal,
    sales_tax: Decimal,
    materials: Decimal,
    invoices_paid: i64,
}

/// One session with miles: its month and miles.
#[derive(FromRow)]
struct MileageRow {
    month: i32,
    miles: Decimal,
}

/// A month's other business expenses, in cents.
#[derive(FromRow)]
struct OtherExpenseRow {
    month: i32,
    cents: i64,
}

#[derive(FromRow)]
struct CostRow {
    month: i32,
    ingredient_costs: Decimal,
    sessions: i64,
}

pub fn year_param(q: &HashMap<String, String>, default: i32) -> Result<i32, AppError> {
    match q.get("year") {
        None => Ok(default),
        Some(y) => y
            .parse::<i32>()
            .ok()
            .filter(|y| (2000..=2100).contains(y))
            .ok_or_else(|| AppError::validation("year must be a year from 2000 to 2100")),
    }
}

/// A run of whole months of one year, in the account's time zone: the P&L's
/// year, or the months an accountant export covers. Bound as SQL parameters
/// $2 to $5 by [`Period::bind`] (start year, start month, end year, end month;
/// the end is the first month after the period).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Period {
    pub year: i32,
    /// 1–12, at most `to_month`.
    pub from_month: i32,
    /// 1–12.
    pub to_month: i32,
}

impl Period {
    pub fn year(year: i32) -> Self {
        Period {
            year,
            from_month: 1,
            to_month: 12,
        }
    }

    /// The first month after the period, as (year, month).
    fn end(&self) -> (i32, i32) {
        if self.to_month == 12 {
            (self.year + 1, 1)
        } else {
            (self.year, self.to_month + 1)
        }
    }

    /// Binds $2 to $5 of [`PAID_IN_PERIOD`] / [`SESSION_IN_PERIOD`].
    pub fn bind<'q, O>(
        &self,
        q: sqlx::query::QueryAs<'q, sqlx::Postgres, O, sqlx::postgres::PgArguments>,
    ) -> sqlx::query::QueryAs<'q, sqlx::Postgres, O, sqlx::postgres::PgArguments> {
        let (end_year, end_month) = self.end();
        q.bind(self.year)
            .bind(self.from_month)
            .bind(end_year)
            .bind(end_month)
    }
}

/// The invoices whose payment counts as revenue (cash basis) in a period:
/// paid, not deleted, `paid_at` within the period in time zone $6. `$1` is
/// the account, $2–$5 the period ([`Period::bind`]). Alias the table `i`.
/// The one place that says which payments count; the P&L and the accountant
/// export both use it, so their totals agree.
pub const PAID_IN_PERIOD: &str = "i.account_id = $1 AND i.status = 'paid' AND i.deleted_at IS NULL
           AND i.paid_at >= make_timestamptz($2, $3, 1, 0, 0, 0, $6)
           AND i.paid_at < make_timestamptz($4, $5, 1, 0, 0, 0, $6)";

/// The sessions whose ingredient costs and miles count in a period: not
/// cancelled, dated within the period and on or before today ($6, the
/// account's date). `$1` is the account, $2–$5 the period. Alias the table `s`.
pub const SESSION_IN_PERIOD: &str = "s.account_id = $1 AND s.status != 'Cancelled'
           AND s.session_date <= $6
           AND s.session_date >= make_date($2, $3, 1)
           AND s.session_date < make_date($4, $5, 1)";

/// The other business expenses that count in a period: dated within it and
/// on or before today ($6, the account's date). `$1` is the account, $2–$5
/// the period. Alias the table `e`. The P&L and the accountant export both
/// use it, so their totals agree.
pub const EXPENSE_IN_PERIOD: &str = "e.account_id = $1
           AND e.expense_date <= $6
           AND e.expense_date >= make_date($2, $3, 1)
           AND e.expense_date < make_date($4, $5, 1)";

/// Paid invoices of `period` by month, in time zone `tz`: the cash-basis
/// revenue (subtotal), sales tax, materials of invoices without a session and
/// count.
async fn revenue_rows(
    conn: &mut PgConnection,
    account_id: i64,
    tz: &str,
    period: Period,
) -> Result<Vec<RevenueRow>, sqlx::Error> {
    let sql = format!(
        "SELECT EXTRACT(MONTH FROM i.paid_at AT TIME ZONE $6)::int AS month,
                COALESCE(SUM(i.subtotal), 0)   AS revenue,
                COALESCE(SUM(i.tax_amount), 0) AS sales_tax,
                COALESCE(SUM(i.materials_cost) FILTER (WHERE i.session_id IS NULL), 0) AS materials,
                COUNT(*)                       AS invoices_paid
         FROM invoices i
         WHERE {PAID_IN_PERIOD}
         GROUP BY 1"
    );
    period
        .bind(sqlx::query_as::<_, RevenueRow>(&sql).bind(account_id))
        .bind(tz)
        .fetch_all(conn)
        .await
}

/// The year's revenue as Profit & Loss counts it (`totals.revenue`): the
/// subtotals of invoices paid in `year` in time zone `tz`. The home kitchen
/// limits compare it with the annual sales limit.
pub async fn year_revenue(
    conn: &mut PgConnection,
    account_id: i64,
    tz: &str,
    year: i32,
) -> Result<Decimal, sqlx::Error> {
    let rows = revenue_rows(conn, account_id, tz, Period::year(year)).await?;
    Ok(rows.iter().map(|r| r.revenue).sum())
}

async fn build(t: &mut Tenant, q: &HashMap<String, String>) -> DbResult<PnlReport> {
    let id = t.account.id;
    let clock = accounts::local_clock(&mut t.tx, id).await?;
    let year = year_param(q, clock.today.year())?;

    let period = Period::year(year);
    let revenue = revenue_rows(&mut t.tx, id, &clock.tz, period).await?;
    let costs_sql = format!(
        "SELECT EXTRACT(MONTH FROM s.session_date)::int AS month,
                COALESCE(SUM(s.ingredient_cost), 0)     AS ingredient_costs,
                COUNT(*)                                AS sessions
         FROM sessions s
         WHERE {SESSION_IN_PERIOD}
         GROUP BY 1"
    );
    let costs = period
        .bind(sqlx::query_as::<_, CostRow>(&costs_sql).bind(id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await?;
    let deposits_received: Decimal = sqlx::query_scalar(
        "SELECT COALESCE(SUM(booking_fee_amount), 0)
         FROM client_intakes
         WHERE account_id = $1 AND deleted_at IS NULL
           AND payment_status IN ('paid', 'paid_offline')
           AND booking_fee_paid_at >= make_timestamptz($3, 1, 1, 0, 0, 0, $2)
           AND booking_fee_paid_at < make_timestamptz($3 + 1, 1, 1, 0, 0, 0, $2)",
    )
    .bind(id)
    .bind(&clock.tz)
    .bind(year)
    .fetch_one(&mut *t.tx)
    .await?;

    // Same sessions as the costs above.
    let mileage_sql = format!(
        "SELECT EXTRACT(MONTH FROM s.session_date)::int AS month,
                s.miles_driven AS miles
         FROM sessions s
         WHERE {SESSION_IN_PERIOD} AND s.miles_driven IS NOT NULL"
    );
    let mileage = period
        .bind(sqlx::query_as::<_, MileageRow>(&mileage_sql).bind(id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await?;
    let other_sql = format!(
        "SELECT EXTRACT(MONTH FROM e.expense_date)::int AS month,
                COALESCE(SUM(e.amount_cents), 0)::bigint AS cents
         FROM business_expenses e
         WHERE {EXPENSE_IN_PERIOD}
         GROUP BY 1"
    );
    let other = period
        .bind(sqlx::query_as::<_, OtherExpenseRow>(&other_sql).bind(id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await?;
    let year_mileage_rate = accounts::get_settings(&mut t.tx, id)
        .await?
        .mileage_rate_for(year);

    let mut months: Vec<PnlMonth> = (1..=12).map(PnlMonth::empty).collect();
    for r in revenue {
        let m = &mut months[(r.month - 1) as usize];
        m.revenue = r.revenue;
        m.sales_tax = r.sales_tax;
        m.ingredient_costs = r.materials;
        m.invoices_paid = r.invoices_paid;
    }
    for r in costs {
        let m = &mut months[(r.month - 1) as usize];
        m.ingredient_costs += r.ingredient_costs;
        m.sessions = r.sessions;
    }
    for r in other {
        months[(r.month - 1) as usize].other_expenses = money::from_cents(r.cents);
    }
    add_mileage(&mut months, &mileage, year_mileage_rate);
    let mut totals = PnlMonth::empty(0);
    for m in &mut months {
        m.net = m.revenue - m.ingredient_costs - m.other_expenses;
        m.net_after_mileage = money::subtract_money(m.net, m.mileage);
        totals.revenue += m.revenue;
        totals.sales_tax += m.sales_tax;
        totals.ingredient_costs += m.ingredient_costs;
        totals.invoices_paid += m.invoices_paid;
        totals.sessions += m.sessions;
        totals.miles += m.miles;
        totals.mileage = money::add_money(&[totals.mileage, m.mileage]);
        totals.miles_without_rate += m.miles_without_rate;
        totals.other_expenses = money::add_money(&[totals.other_expenses, m.other_expenses]);
    }
    totals.net = totals.revenue - totals.ingredient_costs - totals.other_expenses;
    totals.net_after_mileage = money::subtract_money(totals.net, totals.mileage);
    Ok(PnlReport {
        year,
        months,
        totals,
        deposits_received,
        year_mileage_rate,
    })
}

/// Adds each session's miles and mileage (miles × the year's rate, rounded
/// to cents per session) to its month. With no rate, miles add $0 and are
/// counted in `miles_without_rate`.
fn add_mileage(months: &mut [PnlMonth], rows: &[MileageRow], rate: Option<Decimal>) {
    for r in rows {
        let m = &mut months[(r.month - 1) as usize];
        m.miles += r.miles;
        match rate {
            Some(rate) => {
                let cost = money::quantity_times_rate(r.miles, rate);
                m.mileage = money::add_money(&[m.mileage, cost]);
            }
            None => m.miles_without_rate += r.miles,
        }
    }
}

async fn report(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Json<PnlReport>> {
    let report = build(&mut t, &q).await?;
    t.tx.commit().await?;
    Ok(Json(report))
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

fn csv_text(r: &PnlReport) -> String {
    let row = |label: &str, m: &PnlMonth| {
        [
            csv_quote(label),
            csv_quote(&js_num(m.revenue)),
            csv_quote(&js_num(m.ingredient_costs)),
            csv_quote(&js_num(m.net)),
            csv_quote(&js_num(m.sales_tax)),
            csv_quote(&m.invoices_paid.to_string()),
            csv_quote(&m.sessions.to_string()),
            csv_quote(&js_num(m.miles)),
            csv_quote(&js_num(m.mileage)),
            csv_quote(&js_num(m.net_after_mileage)),
            csv_quote(&js_num(m.other_expenses)),
        ]
        .join(",")
    };
    // New columns go at the end (mileage, then other expenses), so a
    // spreadsheet built on an older export still finds every column where it
    // was. "Net" is after ingredient costs and other expenses, before mileage.
    let mut lines = vec![
        "Month,Revenue,Ingredient Costs,Net,Sales Tax Collected,Invoices Paid,Sessions,Miles,Mileage,Net After Mileage,Other Expenses"
            .to_string(),
    ];
    for m in &r.months {
        lines.push(row(
            &format!("{} {}", MONTHS[(m.month - 1) as usize], r.year),
            m,
        ));
    }
    lines.push(row(&format!("Total {}", r.year), &r.totals));
    lines.push(
        [
            csv_quote("Booking deposits received (not in totals)"),
            csv_quote(&js_num(r.deposits_received)),
        ]
        .join(","),
    );
    if r.totals.miles_without_rate > Decimal::ZERO {
        lines.push(
            [
                csv_quote("Miles with no mileage rate (counted at $0)"),
                csv_quote(&js_num(r.totals.miles_without_rate)),
            ]
            .join(","),
        );
    }
    lines.join("\n")
}

async fn export_csv(
    State(state): State<AppState>,
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Response> {
    // A bad year is refused before it can use up the shared export limit.
    year_param(&q, 0)?;
    if let Err(limited) = state
        .account_limits
        .csv_export
        .check(&state.limits_pool, &AccountLimits::key(t.account.id))
        .await
    {
        return Ok(limited.with_code().into_response());
    }
    let report = build(&mut t, &q).await?;
    t.tx.commit().await?;

    let mut res = (StatusCode::OK, csv_text(&report)).into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"pnl-{}.csv\"", report.year))
            .expect("ASCII filename"),
    );
    Ok(res)
}
