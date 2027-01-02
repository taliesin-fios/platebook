// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Export for your accountant: transaction-level CSV files for a year, or a
//! run of its months, that an accountant or bookkeeping software can read.
//!
//! GET /api/costs/accountant/{file}?year=YYYY&from_month=M&to_month=M
//!
//! `file` is one of:
//! - `income`: one row per paid invoice (cash basis, as Profit & Loss counts
//!   revenue: [`pnl::PAID_IN_PERIOD`]), with its subtotal, sales tax, total,
//!   payment method and the chef's payment note (the last column).
//! - `expenses`: the ingredient costs of the sessions Profit & Loss counts
//!   ([`pnl::SESSION_IN_PERIOD`]), the materials cost of paid invoices
//!   that have no session, in the month paid, and the other business
//!   expenses it counts ([`pnl::EXPENSE_IN_PERIOD`]) with their category
//!   and description.
//! - `mileage`: one row per counted session with miles, at the year's rate,
//!   rounded to cents per session like Profit & Loss.
//! - `quickbooks`: the income (invoice totals, positive) and expenses
//!   (negative) in QuickBooks Online's three-column bank-upload format
//!   (Date, Description, Amount; dates as dd/mm/yyyy, as Intuit recommends;
//!   no zero amounts). Mileage isn't a bank transaction, so it isn't in it.
//!
//! Each file is its own download, so a spreadsheet opens it directly and the
//! QuickBooks file uploads as it is. Every download uses the account's CSV
//! export limit, like the other CSV exports. A bad file name or period is
//! refused before it can use up that limit.
//!
//! CSV: RFC 4180 (every field quoted, CRLF line ends), UTF-8 without a byte
//! order mark like the other exports. Text the chef or a client typed
//! (client names, invoice numbers, expense descriptions, payment notes) goes through
//! [`csv_field`], which defuses spreadsheet formulas; amounts and dates are
//! the server's own. Expense descriptions, and every QuickBooks description,
//! are put on one line ([`one_line`]).

use std::collections::HashMap;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::{Datelike, NaiveDate};
use rust_decimal::Decimal;
use sqlx::FromRow;

use crate::accounts;
use crate::db::Tenant;
use crate::error::{AppError, DbResult};
use crate::money;
use crate::rate_limit::AccountLimits;
use crate::routes::costs::{csv_field, csv_quote, one_line};
use crate::routes::expenses::BusinessExpenseCategory;
use crate::routes::invoice_payment::{PAID_ONLINE_SQL, PaymentMethod};
use crate::routes::pnl::{self, EXPENSE_IN_PERIOD, PAID_IN_PERIOD, Period, SESSION_IN_PERIOD};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/accountant/{file}", get(export))
}

/// The files of the export.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportFile {
    Income,
    Expenses,
    Mileage,
    QuickBooks,
}

impl ExportFile {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "income" => Some(Self::Income),
            "expenses" => Some(Self::Expenses),
            "mileage" => Some(Self::Mileage),
            "quickbooks" => Some(Self::QuickBooks),
            _ => None,
        }
    }

    /// The start of the download's file name.
    fn stem(self) -> &'static str {
        match self {
            Self::Income => "income",
            Self::Expenses => "expenses",
            Self::Mileage => "mileage-log",
            Self::QuickBooks => "quickbooks-bank-upload",
        }
    }
}

/// `income-2025.csv`, `income-2025-03.csv` or `income-2025-01-to-03.csv`.
pub fn filename(file: ExportFile, p: Period) -> String {
    let stem = file.stem();
    if p.from_month == 1 && p.to_month == 12 {
        format!("{stem}-{}.csv", p.year)
    } else if p.from_month == p.to_month {
        format!("{stem}-{}-{:02}.csv", p.year, p.from_month)
    } else {
        format!(
            "{stem}-{}-{:02}-to-{:02}.csv",
            p.year, p.from_month, p.to_month
        )
    }
}

fn month_param(q: &HashMap<String, String>, key: &str, default: i32) -> Result<i32, AppError> {
    match q.get(key) {
        None => Ok(default),
        Some(m) => m
            .parse::<i32>()
            .ok()
            .filter(|m| (1..=12).contains(m))
            .ok_or_else(|| AppError::validation(format!("{key} must be a month from 1 to 12"))),
    }
}

/// The period of the query: `year` (default: this year in the account's
/// time zone) and `from_month` to `to_month` (default: the whole year).
pub fn period_param(q: &HashMap<String, String>, this_year: i32) -> Result<Period, AppError> {
    let year = pnl::year_param(q, this_year)?;
    let from_month = month_param(q, "from_month", 1)?;
    let to_month = month_param(q, "to_month", 12)?;
    if from_month > to_month {
        return Err(AppError::validation(
            "from_month must not be after to_month",
        ));
    }
    Ok(Period {
        year,
        from_month,
        to_month,
    })
}

/// One paid invoice.
#[derive(Debug, Clone, FromRow)]
pub struct IncomeRow {
    pub date_paid: NaiveDate,
    pub invoice_number: Option<String>,
    pub client: Option<String>,
    pub subtotal: Decimal,
    pub sales_tax: Decimal,
    pub total: Decimal,
    /// Paid online through Stripe ([`PAID_ONLINE_SQL`]): its recorded
    /// method, or for an invoice paid before methods were recorded, a
    /// completed Stripe checkout at or before it was marked paid (one that
    /// came after a hand-marked payment doesn't make it an online payment).
    pub paid_online: bool,
    /// The recorded method's key (`PaymentMethod`), if any.
    pub payment_method: Option<String>,
    /// The chef's note on the payment.
    pub payment_note: Option<String>,
}

impl IncomeRow {
    /// The Payment Method column: the recorded method, else online when a
    /// Stripe checkout paid it, else "Not recorded".
    fn method_label(&self) -> &'static str {
        match self
            .payment_method
            .as_deref()
            .and_then(PaymentMethod::parse)
        {
            Some(m) => m.label(),
            None if self.paid_online => PaymentMethod::Stripe.label(),
            None => "Not recorded",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpenseCategory {
    /// A session's ingredient cost.
    Ingredients,
    /// The materials cost of a paid invoice without a session (a cake order).
    Materials,
    /// An other business expense (`business_expenses`).
    Business(BusinessExpenseCategory),
}

impl ExpenseCategory {
    fn label(self) -> &'static str {
        match self {
            Self::Ingredients => "Ingredients",
            Self::Materials => "Materials",
            Self::Business(c) => c.label(),
        }
    }
}

/// One expense as Profit & Loss counts it.
#[derive(Debug, Clone)]
pub struct ExpenseRow {
    pub date: NaiveDate,
    pub category: ExpenseCategory,
    pub client: Option<String>,
    /// The invoice of a materials cost.
    pub invoice_number: Option<String>,
    /// What the chef wrote for an other business expense.
    pub description: Option<String>,
    pub amount: Decimal,
}

/// One session with miles.
#[derive(Debug, Clone, FromRow)]
pub struct MileageRow {
    pub date: NaiveDate,
    pub client: Option<String>,
    pub miles: Decimal,
}

#[derive(FromRow)]
struct SessionCost {
    date: NaiveDate,
    client: Option<String>,
    amount: Decimal,
}

#[derive(FromRow)]
struct BusinessCost {
    date: NaiveDate,
    category: String,
    description: String,
    client: Option<String>,
    cents: i64,
}

#[derive(FromRow)]
struct MaterialsCost {
    date: NaiveDate,
    invoice_number: Option<String>,
    client: Option<String>,
    amount: Decimal,
}

/// The client name an invoice row shows: the name on the invoice, else its
/// client's.
const INVOICE_CLIENT_SQL: &str = "COALESCE(NULLIF(i.client_name, ''), c.name)";

async fn income_rows(t: &mut Tenant, tz: &str, p: Period) -> Result<Vec<IncomeRow>, sqlx::Error> {
    let sql = format!(
        "SELECT (i.paid_at AT TIME ZONE $6)::date AS date_paid,
                i.invoice_number,
                {INVOICE_CLIENT_SQL} AS client,
                COALESCE(i.subtotal, 0)   AS subtotal,
                COALESCE(i.tax_amount, 0) AS sales_tax,
                COALESCE(i.total, 0)      AS total,
                {PAID_ONLINE_SQL} AS paid_online,
                i.payment_method, i.payment_note
         FROM invoices i
         LEFT JOIN clients c ON c.id = i.client_id AND c.account_id = i.account_id
         WHERE {PAID_IN_PERIOD}
         ORDER BY i.paid_at, i.id"
    );
    p.bind(sqlx::query_as::<_, IncomeRow>(&sql).bind(t.account.id))
        .bind(tz)
        .fetch_all(&mut *t.tx)
        .await
}

async fn expense_rows(
    t: &mut Tenant,
    clock: &accounts::LocalClock,
    p: Period,
) -> Result<Vec<ExpenseRow>, sqlx::Error> {
    let sessions_sql = format!(
        "SELECT s.session_date AS date, c.name AS client, s.ingredient_cost AS amount
         FROM sessions s
         LEFT JOIN clients c ON c.id = s.client_id AND c.account_id = s.account_id
         WHERE {SESSION_IN_PERIOD}
           AND s.ingredient_cost IS NOT NULL AND s.ingredient_cost <> 0
         ORDER BY s.session_date, s.id"
    );
    let sessions = p
        .bind(sqlx::query_as::<_, SessionCost>(&sessions_sql).bind(t.account.id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await?;
    let materials_sql = format!(
        "SELECT (i.paid_at AT TIME ZONE $6)::date AS date, i.invoice_number,
                {INVOICE_CLIENT_SQL} AS client, i.materials_cost AS amount
         FROM invoices i
         LEFT JOIN clients c ON c.id = i.client_id AND c.account_id = i.account_id
         WHERE {PAID_IN_PERIOD} AND i.session_id IS NULL
           AND i.materials_cost IS NOT NULL AND i.materials_cost <> 0
         ORDER BY i.paid_at, i.id"
    );
    let materials = p
        .bind(sqlx::query_as::<_, MaterialsCost>(&materials_sql).bind(t.account.id))
        .bind(&clock.tz)
        .fetch_all(&mut *t.tx)
        .await?;
    let business_sql = format!(
        "SELECT e.expense_date AS date, e.category, e.description, c.name AS client,
                e.amount_cents AS cents
         FROM business_expenses e
         LEFT JOIN clients c ON c.id = e.client_id AND c.account_id = e.account_id
         WHERE {EXPENSE_IN_PERIOD} AND e.amount_cents <> 0
         ORDER BY e.expense_date, e.id"
    );
    let business = p
        .bind(sqlx::query_as::<_, BusinessCost>(&business_sql).bind(t.account.id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await?;
    let mut rows: Vec<ExpenseRow> = sessions
        .into_iter()
        .map(|s| ExpenseRow {
            date: s.date,
            category: ExpenseCategory::Ingredients,
            client: s.client,
            invoice_number: None,
            description: None,
            amount: s.amount,
        })
        .chain(materials.into_iter().map(|m| ExpenseRow {
            date: m.date,
            category: ExpenseCategory::Materials,
            client: m.client,
            invoice_number: m.invoice_number,
            description: None,
            amount: m.amount,
        }))
        .chain(business.into_iter().map(|b| {
            ExpenseRow {
                date: b.date,
                // The table's CHECK allows only known keys.
                category: ExpenseCategory::Business(
                    BusinessExpenseCategory::parse(&b.category)
                        .unwrap_or(BusinessExpenseCategory::Other),
                ),
                client: b.client,
                invoice_number: None,
                description: Some(b.description),
                amount: money::from_cents(b.cents),
            }
        }))
        .collect();
    // Stable: each kind keeps its own order within a day.
    rows.sort_by_key(|r| r.date);
    Ok(rows)
}

async fn mileage_rows(
    t: &mut Tenant,
    clock: &accounts::LocalClock,
    p: Period,
) -> Result<Vec<MileageRow>, sqlx::Error> {
    let sql = format!(
        "SELECT s.session_date AS date, c.name AS client, s.miles_driven AS miles
         FROM sessions s
         LEFT JOIN clients c ON c.id = s.client_id AND c.account_id = s.account_id
         WHERE {SESSION_IN_PERIOD}
           AND s.miles_driven IS NOT NULL AND s.miles_driven <> 0
         ORDER BY s.session_date, s.id"
    );
    p.bind(sqlx::query_as::<_, MileageRow>(&sql).bind(t.account.id))
        .bind(clock.today)
        .fetch_all(&mut *t.tx)
        .await
}

/// Dollars with two decimals ("300.00", "-12.50").
fn dollars(d: Decimal) -> String {
    format!("{:.2}", money::round_money(d))
}

/// Joins quoted fields into CSV lines, each ending in CRLF (RFC 4180).
fn csv_lines(header: &str, rows: impl IntoIterator<Item = Vec<String>>) -> String {
    let mut out = String::new();
    out.push_str(header);
    out.push_str("\r\n");
    for r in rows {
        out.push_str(&r.join(","));
        out.push_str("\r\n");
    }
    out
}

fn text(v: &Option<String>) -> String {
    csv_field(v.as_deref().unwrap_or_default())
}

pub fn income_csv(rows: &[IncomeRow]) -> String {
    csv_lines(
        "Date Paid,Invoice Number,Client,Subtotal,Sales Tax,Total,Payment Method,Payment Note",
        rows.iter().map(|r| {
            vec![
                csv_quote(&r.date_paid.to_string()),
                text(&r.invoice_number),
                text(&r.client),
                csv_quote(&dollars(r.subtotal)),
                csv_quote(&dollars(r.sales_tax)),
                csv_quote(&dollars(r.total)),
                csv_quote(r.method_label()),
                csv_field(&one_line(r.payment_note.as_deref().unwrap_or_default())),
            ]
        }),
    )
}

fn expense_description(r: &ExpenseRow) -> String {
    match (r.category, r.invoice_number.as_deref()) {
        (ExpenseCategory::Ingredients, _) => "Ingredients for a session".to_string(),
        (ExpenseCategory::Materials, Some(n)) if !n.is_empty() => {
            format!("Materials for invoice {n}")
        }
        (ExpenseCategory::Materials, _) => "Materials for an invoice".to_string(),
        // What the chef wrote, on one line; else the category's name.
        (ExpenseCategory::Business(c), _) => {
            let line = one_line(r.description.as_deref().unwrap_or_default());
            if line.is_empty() {
                c.label().to_string()
            } else {
                line
            }
        }
    }
}

pub fn expenses_csv(rows: &[ExpenseRow]) -> String {
    csv_lines(
        "Date,Category,Description,Client,Invoice Number,Amount",
        rows.iter().map(|r| {
            vec![
                csv_quote(&r.date.to_string()),
                csv_quote(r.category.label()),
                csv_field(&expense_description(r)),
                text(&r.client),
                text(&r.invoice_number),
                csv_quote(&dollars(r.amount)),
            ]
        }),
    )
}

/// A session's mileage: miles × the year's rate, rounded to cents, as
/// Profit & Loss counts it; $0 with no rate.
pub fn mileage_amount(miles: Decimal, rate: Option<Decimal>) -> Decimal {
    rate.map(|r| money::quantity_times_rate(miles, r))
        .unwrap_or(Decimal::ZERO)
}

pub fn mileage_csv(rows: &[MileageRow], rate: Option<Decimal>) -> String {
    csv_lines(
        "Date,Client,Miles,Rate Per Mile,Mileage Deduction",
        rows.iter().map(|r| {
            vec![
                csv_quote(&r.date.to_string()),
                text(&r.client),
                csv_quote(&r.miles.normalize().to_string()),
                // Blank while the year has no rate: its miles count at $0.
                csv_quote(&rate.map(|r| r.normalize().to_string()).unwrap_or_default()),
                csv_quote(&dollars(mileage_amount(r.miles, rate))),
            ]
        }),
    )
}

/// `what`, then the client's name if there is one: "Payment for invoice INV-7, Bo",
/// on one line ([`one_line`]): QuickBooks reads each description as one
/// line, so line breaks, tabs and other control characters become spaces.
fn with_client(what: String, client: &Option<String>) -> String {
    let what = one_line(&what);
    let client = one_line(client.as_deref().unwrap_or_default());
    if client.is_empty() {
        what
    } else {
        format!("{what}, {client}")
    }
}

/// QuickBooks Online's three-column bank upload: income positive (what the
/// client paid, sales tax included), expenses negative; zero amounts left out,
/// as QuickBooks asks; by date.
pub fn quickbooks_csv(income: &[IncomeRow], expenses: &[ExpenseRow]) -> String {
    let mut rows: Vec<(NaiveDate, String, Decimal)> = income
        .iter()
        .map(|r| {
            let what = match r.invoice_number.as_deref() {
                Some(n) if !n.is_empty() => format!("Payment for invoice {n}"),
                _ => "Payment for an invoice".to_string(),
            };
            (r.date_paid, with_client(what, &r.client), r.total)
        })
        .chain(expenses.iter().map(|r| {
            (
                r.date,
                with_client(expense_description(r), &r.client),
                -r.amount,
            )
        }))
        .filter(|(_, _, amount)| !amount.is_zero())
        .collect();
    rows.sort_by_key(|(date, _, _)| *date);
    csv_lines(
        "Date,Description,Amount",
        rows.into_iter().map(|(date, description, amount)| {
            vec![
                csv_quote(&date.format("%d/%m/%Y").to_string()),
                csv_field(&description),
                csv_quote(&dollars(amount)),
            ]
        }),
    )
}

async fn export(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(file): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Response> {
    let Some(file) = ExportFile::parse(&file) else {
        return Err(AppError::not_found_msg("No such export file").into());
    };
    let id = t.account.id;
    let clock = accounts::local_clock(&mut t.tx, id).await?;
    // A bad period is refused before it can use up the shared export limit.
    let period = period_param(&q, clock.today.year())?;
    if let Err(limited) = state
        .account_limits
        .csv_export
        .check(&state.limits_pool, &AccountLimits::key(id))
        .await
    {
        return Ok(limited.with_code().into_response());
    }
    let body = match file {
        ExportFile::Income => income_csv(&income_rows(&mut t, &clock.tz, period).await?),
        ExportFile::Expenses => expenses_csv(&expense_rows(&mut t, &clock, period).await?),
        ExportFile::Mileage => {
            let rows = mileage_rows(&mut t, &clock, period).await?;
            let rate = accounts::get_settings(&mut t.tx, id)
                .await?
                .mileage_rate_for(period.year);
            mileage_csv(&rows, rate)
        }
        ExportFile::QuickBooks => {
            let income = income_rows(&mut t, &clock.tz, period).await?;
            let expenses = expense_rows(&mut t, &clock, period).await?;
            quickbooks_csv(&income, &expenses)
        }
    };
    t.tx.commit().await?;

    let mut res = (StatusCode::OK, body).into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!(
            "attachment; filename=\"{}\"",
            filename(file, period)
        ))
        .expect("ASCII filename"),
    );
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn date(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    fn q(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn periods_default_to_the_whole_year_and_are_validated() {
        assert_eq!(period_param(&q(&[]), 2026).unwrap(), Period::year(2026));
        assert_eq!(
            period_param(
                &q(&[("year", "2025"), ("from_month", "3"), ("to_month", "3")]),
                2026
            )
            .unwrap(),
            Period {
                year: 2025,
                from_month: 3,
                to_month: 3
            }
        );
        for bad in [
            q(&[("from_month", "0")]),
            q(&[("to_month", "13")]),
            q(&[("from_month", "x")]),
            q(&[("from_month", "5"), ("to_month", "4")]),
            q(&[("year", "1999")]),
        ] {
            assert!(period_param(&bad, 2026).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn filenames_name_the_period() {
        let p = |from_month, to_month| Period {
            year: 2025,
            from_month,
            to_month,
        };
        assert_eq!(filename(ExportFile::Income, p(1, 12)), "income-2025.csv");
        assert_eq!(
            filename(ExportFile::Mileage, p(3, 3)),
            "mileage-log-2025-03.csv"
        );
        assert_eq!(
            filename(ExportFile::QuickBooks, p(1, 3)),
            "quickbooks-bank-upload-2025-01-to-03.csv"
        );
    }

    #[test]
    fn typed_text_is_quoted_and_defused_but_amounts_stay_numbers() {
        let income = [IncomeRow {
            date_paid: date("2025-03-15"),
            invoice_number: Some("=1+1".into()),
            client: Some("@Evil \"Co\", Ltd".into()),
            subtotal: d("300"),
            sales_tax: d("24.5"),
            total: d("324.5"),
            paid_online: false,
            payment_method: None,
            payment_note: None,
        }];
        assert_eq!(
            income_csv(&income),
            "Date Paid,Invoice Number,Client,Subtotal,Sales Tax,Total,Payment Method,Payment Note\r\n\
             \"2025-03-15\",\"'=1+1\",\"'@Evil \"\"Co\"\", Ltd\",\"300.00\",\"24.50\",\"324.50\",\"Not recorded\",\"\"\r\n"
        );
        // A recorded method names itself; the note is the chef's text, on one
        // line and defused like the rest.
        let paid = [IncomeRow {
            payment_method: Some("check".into()),
            payment_note: Some("=HYPERLINK(\"x\")\r\n#1042".into()),
            ..income[0].clone()
        }];
        assert!(
            income_csv(&paid).ends_with(",\"Check\",\"'=HYPERLINK(\"\"x\"\") #1042\"\r\n"),
            "{}",
            income_csv(&paid)
        );
        // Stripe: recorded, or (paid before methods were recorded) found.
        let online = [IncomeRow {
            payment_method: Some("stripe".into()),
            ..income[0].clone()
        }];
        assert!(income_csv(&online).contains(",\"Online (Stripe)\","));
        let found = [IncomeRow {
            paid_online: true,
            ..income[0].clone()
        }];
        assert!(income_csv(&found).contains(",\"Online (Stripe)\","));
        for (client, cell) in [
            ("+SUM(A1)", "\"'+SUM(A1)\""),
            ("-2", "\"'-2\""),
            ("\tTab", "\"'\tTab\""),
            ("\rCR", "\"'\rCR\""),
            ("Line\nbreak", "\"Line\nbreak\""),
        ] {
            let rows = [MileageRow {
                date: date("2025-01-02"),
                client: Some(client.into()),
                miles: d("10"),
            }];
            let csv = mileage_csv(&rows, None);
            assert!(csv.contains(&format!(",{cell},")), "{client:?}: {csv}");
        }
    }

    #[test]
    fn mileage_rows_use_the_years_rate_or_count_at_zero() {
        let rows = [MileageRow {
            date: date("2025-06-01"),
            client: Some("Bo".into()),
            miles: d("42.5"),
        }];
        assert_eq!(
            mileage_csv(&rows, Some(d("0.655"))),
            "Date,Client,Miles,Rate Per Mile,Mileage Deduction\r\n\
             \"2025-06-01\",\"Bo\",\"42.5\",\"0.655\",\"27.84\"\r\n"
        );
        assert!(
            mileage_csv(&rows, None).ends_with("\"42.5\",\"\",\"0.00\"\r\n"),
            "no rate: blank rate, $0"
        );
    }

    #[test]
    fn quickbooks_file_is_three_columns_signed_by_date_without_zeros() {
        let income = [
            IncomeRow {
                date_paid: date("2025-03-15"),
                invoice_number: Some("INV-0002".into()),
                client: Some("Bo".into()),
                subtotal: d("300"),
                sales_tax: d("30"),
                total: d("330"),
                paid_online: true,
                payment_method: None,
                payment_note: None,
            },
            IncomeRow {
                date_paid: date("2025-03-16"),
                invoice_number: None,
                client: None,
                subtotal: d("0"),
                sales_tax: d("0"),
                total: d("0"),
                paid_online: false,
                payment_method: None,
                payment_note: None,
            },
        ];
        let expenses = [
            ExpenseRow {
                date: date("2025-03-10"),
                category: ExpenseCategory::Ingredients,
                client: Some("=cmd".into()),
                invoice_number: None,
                description: None,
                amount: d("40"),
            },
            ExpenseRow {
                date: date("2025-04-02"),
                category: ExpenseCategory::Materials,
                client: None,
                invoice_number: Some("INV-0003".into()),
                description: None,
                amount: d("75.25"),
            },
        ];
        assert_eq!(
            quickbooks_csv(&income, &expenses),
            "Date,Description,Amount\r\n\
             \"10/03/2025\",\"Ingredients for a session, =cmd\",\"-40.00\"\r\n\
             \"15/03/2025\",\"Payment for invoice INV-0002, Bo\",\"330.00\"\r\n\
             \"02/04/2025\",\"Materials for invoice INV-0003\",\"-75.25\"\r\n"
        );
    }

    #[test]
    fn quickbooks_descriptions_stay_on_one_line() {
        let income = [IncomeRow {
            date_paid: date("2025-03-15"),
            invoice_number: Some("INV-0009".into()),
            client: Some("Bo\r\nand Jo\nSmith\r".into()),
            subtotal: d("10"),
            sales_tax: d("0"),
            total: d("10"),
            paid_online: false,
            payment_method: None,
            payment_note: None,
        }];
        assert_eq!(
            quickbooks_csv(&income, &[]),
            "Date,Description,Amount\r\n\
             \"15/03/2025\",\"Payment for invoice INV-0009, Bo and Jo Smith\",\"10.00\"\r\n"
        );
    }

    fn business(
        date_s: &str,
        c: BusinessExpenseCategory,
        what: &str,
        client: Option<&str>,
        amount: &str,
    ) -> ExpenseRow {
        ExpenseRow {
            date: date(date_s),
            category: ExpenseCategory::Business(c),
            client: client.map(Into::into),
            invoice_number: None,
            description: Some(what.into()),
            amount: d(amount),
        }
    }

    #[test]
    fn other_business_expenses_have_their_category_and_one_line_description() {
        let rows = [
            business(
                "2025-02-01",
                BusinessExpenseCategory::Insurance,
                "Liability\r\ncover\t2025\u{7}",
                None,
                "129",
            ),
            business(
                "2025-02-03",
                BusinessExpenseCategory::Vehicle,
                "",
                Some("Bo"),
                "12.5",
            ),
            business(
                "2025-02-04",
                BusinessExpenseCategory::Marketing,
                "=HYPERLINK(\"http://example.test\")",
                None,
                "20",
            ),
            business(
                "2025-02-05",
                BusinessExpenseCategory::Other,
                "\t-tab first",
                None,
                "1",
            ),
        ];
        assert_eq!(
            expenses_csv(&rows),
            "Date,Category,Description,Client,Invoice Number,Amount\r\n\
             \"2025-02-01\",\"Insurance\",\"Liability cover 2025\",\"\",\"\",\"129.00\"\r\n\
             \"2025-02-03\",\"Vehicle (other than mileage)\",\"Vehicle (other than mileage)\",\"Bo\",\"\",\"12.50\"\r\n\
             \"2025-02-04\",\"Marketing\",\"'=HYPERLINK(\"\"http://example.test\"\")\",\"\",\"\",\"20.00\"\r\n\
             \"2025-02-05\",\"Other\",\"'-tab first\",\"\",\"\",\"1.00\"\r\n"
        );
        assert_eq!(
            quickbooks_csv(&[], &rows[..2]),
            "Date,Description,Amount\r\n\
             \"01/02/2025\",\"Liability cover 2025\",\"-129.00\"\r\n\
             \"03/02/2025\",\"Vehicle (other than mileage), Bo\",\"-12.50\"\r\n"
        );
    }

    #[test]
    fn quickbooks_descriptions_drop_tabs_and_other_control_characters() {
        let income = [IncomeRow {
            date_paid: date("2025-03-15"),
            invoice_number: Some("INV\t0009".into()),
            client: Some("\tBo\u{0}Chen\u{1b}".into()),
            subtotal: d("10"),
            sales_tax: d("0"),
            total: d("10"),
            paid_online: false,
            payment_method: None,
            payment_note: None,
        }];
        assert_eq!(
            quickbooks_csv(&income, &[]),
            "Date,Description,Amount\r\n\
             \"15/03/2025\",\"Payment for invoice INV 0009, Bo Chen\",\"10.00\"\r\n"
        );
    }
}
