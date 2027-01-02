// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/routes/sessions.js`.
//!
//! GET    /api/sessions                          — list (status, client_id, upcoming, today)
//! POST   /api/sessions                          — create (+ dishes)
//! GET    /api/sessions/:id                      — detail with dishes and margin
//! PUT    /api/sessions/:id                      — partial update (+ replace dishes)
//! DELETE /api/sessions/:id                      — blocked while a non-void invoice is attached
//! POST   /api/sessions/:id/clone                — copy shifted by days_offset
//! POST   /api/sessions/:id/complete             — mark Completed
//! POST   /api/sessions/:id/dishes               — replace the dish list
//! POST   /api/sessions/from-template/:template_id
//! POST   /api/sessions/:id/email-pdf            — email the meal plan PDF to the client
//! GET    /api/sessions/:id/pdf                  — the meal plan PDF
//! GET    /api/sessions/:id/cook-day/pdf         — the chef's cook-day sheet PDF
//!
//! Every `/:id` route first checks the session belongs to the account, like
//! the Node `router.param('id')` guard.

use std::collections::HashMap;
use std::sync::LazyLock;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, NaiveDate};
use regex::Regex;
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{FromRow, PgConnection, Postgres, QueryBuilder};
use ts_rs::TS;

use crate::accounts;
use crate::allergens;
use crate::db::{Tenant, begin_tenant};
use crate::email;
use crate::error::{AppError, BareResult, DbResult};
use crate::js;
use crate::models::{RecipeRow, SUCCESS, SessionRow, Success};
use crate::money;
use crate::ownership::{Scoped, owned};
use crate::pdf::{self, Template, docs};
use crate::routes::costs::{MARGIN_PCT_SQL, pct};
use crate::routes::home_kitchen;
use crate::routes::{JsonBody, body_id, parse_id};
use crate::send_claim::{self, Target};
use crate::serde_util::{json_array, json_text};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/{id}", get(detail).put(update).delete(remove))
        .route("/{id}/clone", post(clone))
        .route("/{id}/complete", post(complete))
        .route("/{id}/dishes", post(replace_dishes))
        .route("/{id}/email-pdf", post(email_pdf))
        .route("/{id}/pdf", get(meal_plan_pdf))
        .route("/{id}/cook-day/pdf", get(cook_day_pdf))
        .route("/from-template/{template_id}", post(from_template))
        .merge(crate::routes::grocery::session_router())
}

pub const SESSION_STATUSES: &[&str] = &["Pending", "Confirmed", "Completed", "Cancelled"];

/// `repeat_every_weeks` from the body: `None` = absent, `Some(None)` = one-off
/// (null, "" or 0), `Some(Some(n))` for 1–8; anything else is a 400.
fn body_repeat(body: &JsonBody) -> Result<Option<Option<i16>>, AppError> {
    let invalid =
        || AppError::validation("repeat_every_weeks must be a whole number from 1 to 8 (or empty)");
    // The raw value, not opt_i64: that rounds 2.5 up and reads junk as "empty".
    let weeks = match body.get("repeat_every_weeks") {
        None => return Ok(None),
        Some(Value::Null) => return Ok(Some(None)),
        Some(Value::String(s)) if s.trim().is_empty() => return Ok(Some(None)),
        Some(Value::String(s)) => s.trim().parse::<i64>().map_err(|_| invalid())?,
        Some(Value::Number(n)) => n.as_i64().ok_or_else(invalid)?,
        Some(_) => return Err(invalid()),
    };
    match weeks {
        0 => Ok(Some(None)),
        1..=8 => Ok(Some(Some(weeks as i16))),
        _ => Err(invalid()),
    }
}

fn invalid_status() -> AppError {
    AppError::validation(format!(
        "Invalid status. Must be one of: {}",
        SESSION_STATUSES.join(", ")
    ))
}

fn session_not_found() -> AppError {
    AppError::not_found_msg("Session not found")
}

/// The `router.param('id')` guard: the id, if this account owns the session.
async fn guard(t: &mut Tenant, raw_id: &str) -> Result<i64, AppError> {
    let id = parse_id(raw_id).ok_or_else(session_not_found)?;
    if !owned(&mut t.tx, Scoped::Sessions, id, t.account.id).await? {
        return Err(session_not_found());
    }
    Ok(id)
}

/// A recipe attached to a session.
#[derive(Debug, Clone, Serialize, FromRow, TS)]
#[ts(export)]
pub struct SessionDish {
    #[ts(type = "number")]
    pub session_dish_id: i64,
    pub sort_order: Option<i32>,
    #[serde(flatten)]
    #[sqlx(flatten)]
    #[ts(flatten)]
    pub recipe: RecipeRow,
    #[sqlx(skip)]
    pub total_time: i32,
}

#[derive(FromRow)]
struct DetailRow {
    #[sqlx(flatten)]
    session: SessionRow,
    client_name: Option<String>,
    client_email: Option<String>,
    client_allergens: Option<Value>,
    household_type: Option<String>,
    client_serving_size: Option<i32>,
}

/// GET /api/sessions/:id and the body of most session mutations.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct SessionDetail {
    #[serde(flatten)]
    #[ts(flatten)]
    pub session: SessionRow,
    pub client_name: Option<String>,
    pub client_email: Option<String>,
    #[serde(serialize_with = "json_array::serialize")]
    #[ts(type = "string[]")]
    pub client_allergens: Option<Value>,
    pub household_type: Option<String>,
    pub client_serving_size: Option<i32>,
    pub dishes: Vec<SessionDish>,
    #[ts(type = "number")]
    pub gross_margin: Decimal,
    #[ts(type = "number")]
    pub margin_pct: Decimal,
}

/// Port of `getSessionWithDetails(db, id)`.
pub async fn session_with_details(
    conn: &mut PgConnection,
    id: i64,
) -> Result<Option<SessionDetail>, sqlx::Error> {
    let Some(row) = sqlx::query_as::<_, DetailRow>(
        "SELECT s.*, c.name AS client_name, c.email AS client_email,
                c.allergens AS client_allergens,
                c.household_type, c.serving_size AS client_serving_size
         FROM sessions s LEFT JOIN clients c ON c.id = s.client_id
         WHERE s.id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let mut dishes = sqlx::query_as::<_, SessionDish>(
        "SELECT sd.id AS session_dish_id, sd.sort_order, r.*
         FROM session_dishes sd JOIN recipes r ON r.id = sd.recipe_id
         WHERE sd.session_id = $1
         ORDER BY sd.sort_order ASC, sd.id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    for d in &mut dishes {
        d.total_time = d.recipe.total_time();
    }
    let fee = row.session.service_fee.unwrap_or_default();
    let cost = row.session.ingredient_cost.unwrap_or_default();
    let gross = money::subtract_money(fee, cost);
    Ok(Some(SessionDetail {
        margin_pct: pct(gross, fee),
        gross_margin: gross,
        session: row.session,
        client_name: row.client_name,
        client_email: row.client_email,
        client_allergens: row.client_allergens,
        household_type: row.household_type,
        client_serving_size: row.client_serving_size,
        dishes,
    }))
}

async fn details_or_404(conn: &mut PgConnection, id: i64) -> Result<SessionDetail, AppError> {
    session_with_details(conn, id)
        .await?
        .ok_or_else(session_not_found)
}

/// True if every id is an active recipe of this account (`allRecipesOwned`).
async fn all_recipes_owned(
    conn: &mut PgConnection,
    raw: &[Value],
    account_id: i64,
) -> Result<bool, sqlx::Error> {
    let mut unique: Vec<i64> = Vec::new();
    for v in raw {
        let Some(n) = js::integer(v) else {
            return Ok(false);
        };
        if !unique.contains(&n) {
            unique.push(n);
        }
    }
    let found: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM recipes WHERE account_id = $1 AND id = ANY($2) AND is_active",
    )
    .bind(account_id)
    .bind(&unique)
    .fetch_one(conn)
    .await?;
    Ok(found == unique.len() as i64)
}

/// Refuses the save (409 `ALLERGEN_CONFLICT`) when a dish now on the session
/// contains one of its client's allergens, unless the body says the chef
/// acknowledged it (`allergen_acknowledged: true`). Runs after the writes,
/// inside the transaction, so a refusal rolls them back.
async fn check_allergens(
    conn: &mut PgConnection,
    session_id: i64,
    body: &JsonBody,
) -> Result<(), AppError> {
    if body.truthy("allergen_acknowledged") {
        return Ok(());
    }
    let conflicts = allergens::session_conflicts(conn, session_id).await?;
    if conflicts.is_empty() {
        return Ok(());
    }
    let found: Vec<&str> = allergens::KEYWORDS
        .iter()
        .map(|(a, _)| *a)
        .filter(|a| conflicts.iter().any(|c| c.allergens.contains(a)))
        .collect();
    let dishes: Vec<&str> = conflicts.iter().map(|c| c.name.as_str()).collect();
    Err(AppError::new(
        StatusCode::CONFLICT,
        "ALLERGEN_CONFLICT",
        format!(
            "{} contain{} the client's allergens ({}). Acknowledge the conflict to save anyway.",
            dishes.join(", "),
            if dishes.len() == 1 { "s" } else { "" },
            found.join(", ")
        ),
    )
    .with("allergens", json!(found))
    .with("recipes", json!(conflicts)))
}

async fn insert_dishes(
    conn: &mut PgConnection,
    session_id: i64,
    recipe_ids: &[i64],
) -> Result<(), sqlx::Error> {
    for (i, rid) in recipe_ids.iter().enumerate() {
        sqlx::query(
            "INSERT INTO session_dishes (session_id, recipe_id, sort_order) VALUES ($1, $2, $3)",
        )
        .bind(session_id)
        .bind(rid)
        .bind(i as i32)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

static DATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("regex"));

/// A `YYYY-MM-DD` body field. Blank/`null` is `None`; anything else must be a
/// real date (SQLite stored any text; Postgres has a DATE column).
pub fn body_date(body: &JsonBody, key: &str) -> Result<Option<NaiveDate>, AppError> {
    match body.opt_text(key) {
        None => Ok(None),
        Some(s) if s.trim().is_empty() => Ok(None),
        Some(s) => {
            let day = s.get(..10).unwrap_or(&s);
            NaiveDate::parse_from_str(day, "%Y-%m-%d")
                .map(Some)
                .map_err(|_| AppError::validation(format!("{key} must be a date (YYYY-MM-DD)")))
        }
    }
}

/// Servings a session can be booked for: any household from 1 to 50.
pub const SERVINGS_RANGE: std::ops::RangeInclusive<i64> = 1..=50;

/// `serving_size` from the body: `Ok(None)` when absent or blank, else a
/// whole number in [`SERVINGS_RANGE`] (`400 VALIDATION_ERROR` otherwise).
fn body_servings(body: &JsonBody) -> Result<Option<i32>, AppError> {
    match body.get("serving_size") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(s)) if s.trim().is_empty() => return Ok(None),
        Some(_) => {}
    }
    match body.opt_i64("serving_size") {
        Some(n) if SERVINGS_RANGE.contains(&n) => Ok(Some(n as i32)),
        _ => Err(AppError::validation(format!(
            "serving_size must be a whole number from {} to {}",
            SERVINGS_RANGE.start(),
            SERVINGS_RANGE.end()
        ))),
    }
}

/// Most round-trip miles a session may record.
pub const MAX_MILES: Decimal = Decimal::from_parts(10_000, 0, 0, false, 0);

/// `miles_driven` from the body: `None` = absent, `Some(None)` = cleared
/// (null or blank), `Some(Some(miles))` from 0 to [`MAX_MILES`], to a tenth
/// of a mile. Anything else is a 400.
fn body_miles(body: &JsonBody) -> Result<Option<Option<Decimal>>, AppError> {
    body.get("miles_driven")
        .map(|raw| {
            crate::routes::opt_bounded_decimal(raw, "miles_driven", Decimal::ZERO, MAX_MILES, 1)
        })
        .transpose()
}

/// `meals_served` from the body: `None` = absent, `Some(None)` = cleared
/// (null or blank: count the serving size), `Some(Some(n))` a whole number
/// from 0 to [`home_kitchen::MAX_MEALS_SERVED`]. Anything else is a 400.
fn body_meals(body: &JsonBody) -> Result<Option<Option<i32>>, AppError> {
    body.get("meals_served")
        .map(|raw| {
            home_kitchen::whole_number(raw, "meals_served", 0, home_kitchen::MAX_MEALS_SERVED)
                .map(|n| n.map(|n| n as i32))
        })
        .transpose()
}

/// `prepared_at_home` from the body: `None` = absent, `Some(None)` = not
/// marked (null), `Some(Some(b))` true or false (or 1 / 0). Anything else is
/// a 400.
fn body_home(body: &JsonBody) -> Result<Option<Option<bool>>, AppError> {
    body.get("prepared_at_home")
        .map(|raw| home_kitchen::flag(raw, "prepared_at_home"))
        .transpose()
}

/// GET /api/sessions row.
#[derive(Debug, Serialize, FromRow, TS)]
#[ts(export)]
pub struct SessionListItem {
    #[serde(flatten)]
    #[sqlx(flatten)]
    #[ts(flatten)]
    pub session: SessionRow,
    pub client_name: Option<String>,
    pub client_email: Option<String>,
    /// Raw JSON array text: the list route doesn't parse it.
    #[serde(serialize_with = "json_text::serialize")]
    #[ts(type = "string | null")]
    pub client_allergens: Option<Value>,
    #[ts(type = "number")]
    pub dish_count: i64,
    #[ts(type = "number")]
    pub gross_margin: Option<Decimal>,
    #[ts(type = "number")]
    pub margin_pct: Option<Decimal>,
}

async fn list(
    mut t: Tenant,
    Query(q): Query<HashMap<String, String>>,
) -> DbResult<Json<Vec<SessionListItem>>> {
    let status = q.get("status").filter(|s| !s.is_empty());
    if let Some(s) = status
        && !SESSION_STATUSES.contains(&s.as_str())
    {
        return Err(invalid_status().into());
    }
    let upcoming = q.get("upcoming").map(String::as_str) == Some("true");
    // The client sends its own local YYYY-MM-DD so "upcoming" doesn't drop
    // today's session in the evening; else the account's local date.
    let client_today = q
        .get("today")
        .filter(|d| DATE_RE.is_match(d))
        .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok());

    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!(
        "SELECT s.*, c.name AS client_name, c.email AS client_email,
                c.allergens AS client_allergens,
                COUNT(sd.id) AS dish_count,
                (s.service_fee - s.ingredient_cost) AS gross_margin,
                {MARGIN_PCT_SQL} AS margin_pct
         FROM sessions s
         LEFT JOIN clients c ON c.id = s.client_id
         LEFT JOIN session_dishes sd ON sd.session_id = s.id
         WHERE s.account_id = "
    ));
    qb.push_bind(t.account.id);
    if let Some(s) = status {
        qb.push(" AND s.status = ").push_bind(s.clone());
    }
    if let Some(c) = q.get("client_id").filter(|c| !c.is_empty()) {
        // SQLite compared the text param to the integer column; junk matched nothing.
        qb.push(" AND s.client_id = ")
            .push_bind(parse_id(c).unwrap_or(-1));
    }
    if upcoming {
        let today = match client_today {
            Some(d) => d,
            None => accounts::local_clock(&mut t.tx, t.account.id).await?.today,
        };
        qb.push(" AND s.session_date >= ").push_bind(today);
        qb.push(" AND s.status NOT IN ('Cancelled', 'Completed')");
    }
    qb.push(" GROUP BY s.id, c.id ORDER BY s.session_date ");
    qb.push(if upcoming {
        "ASC NULLS FIRST, s.id"
    } else {
        "DESC NULLS LAST, s.id"
    });
    let rows = qb
        .build_query_as::<SessionListItem>()
        .fetch_all(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(rows))
}

async fn active_client(
    conn: &mut PgConnection,
    id: Option<i64>,
    account_id: i64,
) -> Result<bool, sqlx::Error> {
    let Some(id) = id else { return Ok(false) };
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM clients WHERE id = $1 AND account_id = $2 AND is_active)",
    )
    .bind(id)
    .bind(account_id)
    .fetch_one(conn)
    .await
}

fn recipes_not_found() -> AppError {
    AppError::validation("One or more recipe IDs not found")
}

async fn create(mut t: Tenant, body: JsonBody) -> DbResult<(StatusCode, Json<SessionDetail>)> {
    let account = t.account.id;
    if !body.truthy("client_id") {
        return Err(AppError::validation("client_id is required").into());
    }
    let client_id = body_id(body.get("client_id"));
    if !active_client(&mut t.tx, client_id, account).await? {
        return Err(AppError::validation("Client not found").into());
    }
    if let Some(s) = body.text_or_none("status")
        && !SESSION_STATUSES.contains(&s.as_str())
    {
        return Err(invalid_status().into());
    }
    let recipe_values = match body.get("recipe_ids") {
        Some(Value::Array(a)) if !a.is_empty() => a.clone(),
        _ => vec![],
    };
    if !recipe_values.is_empty() && !all_recipes_owned(&mut t.tx, &recipe_values, account).await? {
        return Err(recipes_not_found().into());
    }
    let session_date = body_date(&body, "session_date")?;
    let repeat = body_repeat(&body)?.flatten();
    let servings = body_servings(&body)?.unwrap_or(4);
    let miles = body_miles(&body)?.flatten();
    let meals = body_meals(&body)?.flatten();
    let home = body_home(&body)?.flatten();

    let id: i64 = sqlx::query_scalar(
        "INSERT INTO sessions (
           account_id, client_id, session_date, session_time, serving_size, session_window_hours,
           status, service_fee, ingredient_cost, chef_notes, template_name, repeat_every_weeks,
           miles_driven, meals_served, prepared_at_home
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id",
    )
    .bind(account)
    .bind(client_id)
    .bind(session_date)
    .bind(body.opt_text("session_time"))
    .bind(servings)
    .bind(body.decimal_or("session_window_hours", Decimal::new(3, 0)))
    .bind(
        body.text_or_none("status")
            .unwrap_or_else(|| "Pending".into()),
    )
    .bind(body.decimal_or("service_fee", Decimal::ZERO))
    .bind(body.decimal_or("ingredient_cost", Decimal::ZERO))
    .bind(body.opt_text("chef_notes"))
    .bind(body.opt_text("template_name"))
    .bind(repeat)
    .bind(miles)
    .bind(meals)
    .bind(home)
    .fetch_one(&mut *t.tx)
    .await?;

    let ids: Vec<i64> = recipe_values.iter().filter_map(js::integer).collect();
    insert_dishes(&mut t.tx, id, &ids).await?;
    check_allergens(&mut t.tx, id, &body).await?;
    let res = details_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(res)))
}

async fn detail(mut t: Tenant, Path(raw_id): Path<String>) -> DbResult<Json<SessionDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let res = details_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(res))
}

async fn update(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> DbResult<Json<SessionDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let account = t.account.id;

    if body.has("status") {
        let s = body.opt_text("status").unwrap_or_default();
        if !SESSION_STATUSES.contains(&s.as_str()) {
            return Err(invalid_status().into());
        }
    }
    let repeat = body_repeat(&body)?;
    let miles = body_miles(&body)?;
    let meals = body_meals(&body)?;
    let home = body_home(&body)?;
    // If reassigning the client, the target must exist and be active
    if body.has("client_id")
        && !active_client(&mut t.tx, body_id(body.get("client_id")), account).await?
    {
        return Err(AppError::validation("Client not found").into());
    }

    // The slot before the update: a reminder already sent for it is resent
    // if the date or time moves.
    let old_slot: Option<(Option<NaiveDate>, Option<String>)> =
        if body.has("session_date") || body.has("session_time") {
            sqlx::query_as("SELECT session_date, session_time FROM sessions WHERE id = $1")
                .bind(id)
                .fetch_optional(&mut *t.tx)
                .await?
        } else {
            None
        };

    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new("UPDATE sessions SET ");
    let mut sets = qb.separated(", ");
    let mut changed = false;
    if body.has("client_id") {
        sets.push("client_id = ")
            .push_bind_unseparated(body_id(body.get("client_id")));
        changed = true;
    }
    if body.has("session_date") {
        sets.push("session_date = ")
            .push_bind_unseparated(body_date(&body, "session_date")?);
        changed = true;
    }
    for f in ["session_time", "status", "chef_notes", "template_name"] {
        if body.has(f) {
            sets.push(format!("{f} = "))
                .push_bind_unseparated(body.opt_text(f));
            changed = true;
        }
    }
    if let Some(r) = repeat {
        sets.push("repeat_every_weeks = ").push_bind_unseparated(r);
        changed = true;
    }
    if let Some(m) = miles {
        sets.push("miles_driven = ").push_bind_unseparated(m);
        changed = true;
    }
    if let Some(m) = meals {
        sets.push("meals_served = ").push_bind_unseparated(m);
        changed = true;
    }
    if let Some(h) = home {
        sets.push("prepared_at_home = ").push_bind_unseparated(h);
        changed = true;
    }
    if body.has("serving_size") {
        // Blank keeps the column's old meaning (NULL: "use the default").
        sets.push("serving_size = ")
            .push_bind_unseparated(body_servings(&body)?);
        changed = true;
    }
    for f in ["session_window_hours", "service_fee", "ingredient_cost"] {
        if body.has(f) {
            sets.push(format!("{f} = "))
                .push_bind_unseparated(body.opt_decimal(f));
            changed = true;
        }
    }
    if changed {
        qb.push(" WHERE id = ")
            .push_bind(id)
            .push(" AND account_id = ")
            .push_bind(t.account.id);
        qb.build().execute(&mut *t.tx).await?;
    }
    if let Some((date, time)) = old_slot {
        sqlx::query(
            "UPDATE sessions SET client_reminder_sent_at = NULL, chef_reminder_sent_at = NULL
             WHERE id = $1 AND account_id = $4
               AND (session_date IS DISTINCT FROM $2 OR session_time IS DISTINCT FROM $3)",
        )
        .bind(id)
        .bind(date)
        .bind(time)
        .bind(t.account.id)
        .execute(&mut *t.tx)
        .await?;
    }

    if let Some(raw) = body.get("recipe_ids") {
        let Value::Array(values) = raw else {
            return Err(AppError::validation("recipe_ids must be an array").into());
        };
        // Validate every referenced recipe before swapping dishes
        if !values.is_empty() && !all_recipes_owned(&mut t.tx, values, account).await? {
            return Err(recipes_not_found().into());
        }
        sqlx::query("DELETE FROM session_dishes WHERE session_id = $1")
            .bind(id)
            .execute(&mut *t.tx)
            .await?;
        let ids: Vec<i64> = values.iter().filter_map(js::integer).collect();
        insert_dishes(&mut t.tx, id, &ids).await?;
    }
    // A new dish list or a new client is re-checked; other edits aren't.
    if body.has("recipe_ids") || body.has("client_id") {
        check_allergens(&mut t.tx, id, &body).await?;
    }

    let res = details_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(res))
}

async fn remove(mut t: Tenant, Path(raw_id): Path<String>) -> DbResult<Json<Success>> {
    let id = guard(&mut t, &raw_id).await?;
    // Block deletion while a non-void invoice is linked — protect financial records
    let active: Option<(i64, Option<String>)> = sqlx::query_as(
        "SELECT id, invoice_number FROM invoices
         WHERE session_id = $1 AND status IS DISTINCT FROM 'void' ORDER BY id LIMIT 1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *t.tx)
    .await?;
    if let Some((inv_id, number)) = active {
        let label = number
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("#{inv_id}"));
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "INVOICE_ATTACHED",
            format!("Cannot delete session — invoice {label} is attached. Void the invoice first."),
        )
        .with("invoice_id", inv_id)
        .into());
    }
    // Only void invoices are left: keep them as records (with their payment
    // events), no longer linked to the session.
    sqlx::query(
        "UPDATE invoices SET session_id = NULL, updated_at = now()
          WHERE session_id = $1 AND account_id = $2",
    )
    .bind(id)
    .bind(t.account.id)
    .execute(&mut *t.tx)
    .await?;
    sqlx::query("DELETE FROM sessions WHERE id = $1 AND account_id = $2")
        .bind(id)
        .bind(t.account.id)
        .execute(&mut *t.tx)
        .await?;
    t.tx.commit().await?;
    Ok(Json(SUCCESS))
}

async fn clone(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> DbResult<(StatusCode, Json<SessionDetail>)> {
    let id = guard(&mut t, &raw_id).await?;
    let days = body
        .get("days_offset")
        .and_then(js::parse_int)
        .ok_or_else(|| AppError::validation("days_offset must be an integer"))?;
    if !(-366..=366).contains(&days) {
        return Err(AppError::validation("days_offset must be between -366 and 366").into());
    }
    let src = sqlx::query_as::<_, SessionRow>("SELECT * FROM sessions WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut *t.tx)
        .await?
        .ok_or_else(session_not_found)?;
    let new_date = src.session_date.map(|d| d + Duration::days(days));

    let new_id: i64 = sqlx::query_scalar(
        "INSERT INTO sessions (
           account_id, client_id, session_date, session_time, serving_size, session_window_hours,
           status, service_fee, ingredient_cost, chef_notes, template_name,
           miles_driven, meals_served, prepared_at_home
         ) VALUES ($1, $2, $3, $4, $5, $6, 'Pending', $7, $8, $9, $10, $11, $12, $13) RETURNING id",
    )
    .bind(t.account.id)
    .bind(src.client_id)
    .bind(new_date)
    .bind(&src.session_time)
    .bind(src.serving_size)
    .bind(src.session_window_hours)
    .bind(src.service_fee)
    .bind(src.ingredient_cost)
    .bind(&src.chef_notes)
    .bind(&src.template_name)
    .bind(src.miles_driven)
    .bind(src.meals_served)
    .bind(src.prepared_at_home)
    .fetch_one(&mut *t.tx)
    .await?;
    sqlx::query(
        "INSERT INTO session_dishes (session_id, recipe_id, sort_order)
         SELECT $1, recipe_id, sort_order FROM session_dishes WHERE session_id = $2
         ORDER BY sort_order, id",
    )
    .bind(new_id)
    .bind(id)
    .execute(&mut *t.tx)
    .await?;
    let res = details_or_404(&mut t.tx, new_id).await?;
    t.tx.commit().await?;
    Ok((StatusCode::CREATED, Json(res)))
}

/// POST /api/sessions/:id/complete: the completed session, plus the session
/// its repeat booked (or had already booked), if it repeats.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct CompletedSession {
    #[serde(flatten)]
    #[ts(flatten)]
    pub session: SessionDetail,
    #[ts(type = "number | null")]
    pub next_session_id: Option<i64>,
    #[ts(type = "string | null")]
    pub next_session_date: Option<NaiveDate>,
}

/// Books the follow-up of repeating session `id`: same client, time, menu,
/// fees, miles, meals and home kitchen mark, `repeat_every_weeks` later,
/// Pending. A no-op for one-off or undated sessions and for inactive clients.
/// The unique index on `(account_id, repeat_of)` makes it happen at most once
/// per session.
/// Returns the follow-up (new or existing), if there is one.
async fn book_repeat(
    conn: &mut PgConnection,
    id: i64,
    account_id: i64,
) -> Result<Option<(i64, Option<NaiveDate>)>, sqlx::Error> {
    let new_id: Option<i64> = sqlx::query_scalar(
        "INSERT INTO sessions (
           account_id, client_id, session_date, session_time, serving_size, session_window_hours,
           status, service_fee, ingredient_cost, chef_notes, template_name,
           repeat_every_weeks, repeat_of, miles_driven, meals_served, prepared_at_home
         )
         SELECT s.account_id, s.client_id, s.session_date + s.repeat_every_weeks * 7,
                s.session_time, s.serving_size, s.session_window_hours, 'Pending',
                s.service_fee, s.ingredient_cost, s.chef_notes, s.template_name,
                s.repeat_every_weeks, s.id, s.miles_driven, s.meals_served,
                s.prepared_at_home
         FROM sessions s JOIN clients c ON c.id = s.client_id
         WHERE s.id = $1 AND s.account_id = $2
           AND s.repeat_every_weeks IS NOT NULL AND s.session_date IS NOT NULL
           AND c.is_active IS NOT FALSE
         ON CONFLICT (account_id, repeat_of) WHERE repeat_of IS NOT NULL DO NOTHING
         RETURNING id",
    )
    .bind(id)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(new_id) = new_id {
        sqlx::query(
            "INSERT INTO session_dishes (session_id, recipe_id, sort_order)
             SELECT $1, sd.recipe_id, sd.sort_order FROM session_dishes sd
             JOIN recipes r ON r.id = sd.recipe_id
             WHERE sd.session_id = $2 AND r.is_active
             ORDER BY sd.sort_order, sd.id",
        )
        .bind(new_id)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    }
    sqlx::query_as("SELECT id, session_date FROM sessions WHERE account_id = $1 AND repeat_of = $2")
        .bind(account_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
}

async fn complete(mut t: Tenant, Path(raw_id): Path<String>) -> DbResult<Json<CompletedSession>> {
    let id = guard(&mut t, &raw_id).await?;
    // Atomic: only proceeds if the session is not already Completed
    let res = sqlx::query(
        "UPDATE sessions SET status = 'Completed', completed_at = now()
         WHERE id = $1 AND account_id = $2 AND status IS DISTINCT FROM 'Completed'",
    )
    .bind(id)
    .bind(t.account.id)
    .execute(&mut *t.tx)
    .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "ALREADY_COMPLETED",
            "Session is already completed",
        )
        .into());
    }
    let next = book_repeat(&mut t.tx, id, t.account.id).await?;
    let detail = details_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(CompletedSession {
        session: detail,
        next_session_id: next.map(|(id, _)| id),
        next_session_date: next.and_then(|(_, d)| d),
    }))
}

async fn replace_dishes(
    mut t: Tenant,
    Path(raw_id): Path<String>,
    body: JsonBody,
) -> DbResult<Json<SessionDetail>> {
    let id = guard(&mut t, &raw_id).await?;
    let values = match body.get("recipe_ids") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err(AppError::validation("recipe_ids must be an array").into()),
    };
    if !values.is_empty() && !all_recipes_owned(&mut t.tx, &values, t.account.id).await? {
        return Err(recipes_not_found().into());
    }
    sqlx::query("DELETE FROM session_dishes WHERE session_id = $1")
        .bind(id)
        .execute(&mut *t.tx)
        .await?;
    let ids: Vec<i64> = values.iter().filter_map(js::integer).collect();
    insert_dishes(&mut t.tx, id, &ids).await?;
    check_allergens(&mut t.tx, id, &body).await?;
    let res = details_or_404(&mut t.tx, id).await?;
    t.tx.commit().await?;
    Ok(Json(res))
}

/// POST /api/sessions/from-template/:template_id.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct FromTemplateResponse {
    #[ts(type = "number[]")]
    pub recipe_ids: Vec<i64>,
    pub template_name: String,
}

async fn from_template(
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<Json<FromTemplateResponse>> {
    let not_found = || AppError::not_found_msg("Template not found");
    let id = parse_id(&raw_id).ok_or_else(not_found)?;
    let template = sqlx::query_as::<_, crate::models::SessionTemplateRow>(
        "SELECT * FROM session_templates WHERE id = $1 AND account_id = $2",
    )
    .bind(id)
    .bind(t.account.id)
    .fetch_optional(&mut *t.tx)
    .await?
    .ok_or_else(not_found)?;
    // Only recipes a session can still take: a template keeps the ids of
    // recipes deleted since, and a new session refuses those.
    let ids = template.ids();
    let active: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM recipes WHERE account_id = $1 AND id = ANY($2) AND is_active",
    )
    .bind(t.account.id)
    .bind(&ids)
    .fetch_all(&mut *t.tx)
    .await?;
    let recipe_ids: Vec<i64> = ids.into_iter().filter(|id| active.contains(id)).collect();
    t.tx.commit().await?;
    Ok(Json(FromTemplateResponse {
        recipe_ids,
        template_name: template.name,
    }))
}

/// GET /api/sessions/:id/pdf: the client meal plan.
async fn meal_plan_pdf(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<Response> {
    pdf::check_limit(&state, t.account.id).await?;
    let id = guard(&mut t, &raw_id).await?;
    let session = details_or_404(&mut t.tx, id).await?;
    let conflicts = allergens::session_conflicts(&mut t.tx, id).await?;
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    t.tx.commit().await?;
    let bytes = pdf::render_blocking(
        Template::MealPlan,
        docs::meal_plan(&session, &settings, &conflicts),
        vec![],
    )
    .await?;
    Ok(pdf::response(bytes, &docs::meal_plan_filename(&session)))
}

/// GET /api/sessions/:id/cook-day/pdf: the chef's one-page sheet for the
/// day (where, who, allergies and diet, menu, grocery checklist). The same
/// details as the day-before prep sheet email, which only goes out when email
/// is set up; no fee, cost or margin.
async fn cook_day_pdf(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> DbResult<Response> {
    pdf::check_limit(&state, t.account.id).await?;
    let id = guard(&mut t, &raw_id).await?;
    let sheet = crate::reminders::prep_sheet(&mut t.tx, id, t.account.id)
        .await?
        .ok_or_else(session_not_found)?;
    let conflicts = allergens::session_conflicts(&mut t.tx, id).await?;
    let groceries =
        crate::routes::grocery::session_lines(&mut t.tx, id, sheet.serving_size).await?;
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    let clock = accounts::local_clock(&mut t.tx, t.account.id).await?;
    t.tx.commit().await?;
    let filename = docs::cook_day_filename(sheet.session_date, &sheet.client_name);
    let bytes = pdf::render_blocking(
        Template::CookDay,
        docs::cook_day(
            &sheet,
            &conflicts,
            groceries,
            &settings,
            &clock.tz,
            clock.today,
        ),
        vec![],
    )
    .await?;
    Ok(pdf::response(bytes, &filename))
}

/// POST /api/sessions/:id/email-pdf and POST /api/invoices/:id/email.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct EmailSentResponse {
    #[ts(type = "true")]
    pub success: bool,
    pub sent_to: String,
    /// `smtp`: accepted by the mail server (not proof it reached an inbox).
    /// `captured`: kept in the local test outbox, not sent.
    pub delivery: email::Delivery,
}

async fn email_pdf(
    State(state): State<AppState>,
    mut t: Tenant,
    Path(raw_id): Path<String>,
) -> BareResult<Json<EmailSentResponse>> {
    let id = guard(&mut t, &raw_id)
        .await
        .map_err(|e| e.restyle(crate::error::ErrorStyle::Db))?;
    email::check_limit(&state, t.account.id).await?;
    // One send at a time, and none right after a successful one (see
    // send_claim). Undone if a check below refuses the send.
    if email::unavailable(&state).is_none()
        && let Err(refused) =
            send_claim::claim(&mut t.tx, &state.config, Target::MealPlan, id, t.account.id).await?
    {
        return Err(refused.to_app_error(Target::MealPlan).into());
    }
    let Some(session) = session_with_details(&mut t.tx, id).await? else {
        return Err(AppError::bare(StatusCode::NOT_FOUND, "Session not found").into());
    };
    let client: Option<(Option<String>, String)> =
        sqlx::query_as("SELECT email, name FROM clients WHERE id = $1")
            .bind(session.session.client_id)
            .fetch_optional(&mut *t.tx)
            .await?;
    let Some((Some(to), name)) =
        client.filter(|(e, _)| e.as_deref().is_some_and(|e| !e.is_empty()))
    else {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "NO_EMAIL",
            "Client has no email address on file",
        )
        .into());
    };

    // The attachment is always rendered here: emailing bytes from the request
    // would let any account mail arbitrary files to any address.
    let settings = accounts::get_settings(&mut t.tx, t.account.id).await?;
    let conflicts = allergens::session_conflicts(&mut t.tx, id).await?;
    let account_id = t.account.id;
    // Don't hold the transaction across rendering and SMTP (which may retry).
    t.tx.commit().await?;
    // Rendering, sending and recording the outcome run as a task of their
    // own: a dropped request (the browser closed mid-send) must not leave a
    // sent message unrecorded, or the next click after the claim expires
    // would send it again.
    let sent_to = to.clone();
    let delivery = send_claim::run_to_completion(async move {
        // No transport: fail (and record it) without rendering a PDF nobody gets.
        let sent = if let Some(err) = email::unavailable(&state) {
            Err(err)
        } else {
            let pdf = match pdf::render_blocking(
                Template::MealPlan,
                docs::meal_plan(&session, &settings, &conflicts),
                vec![],
            )
            .await
            {
                Ok(pdf) => pdf,
                Err(e) => {
                    send_claim::release(&state.pool, Target::MealPlan, id, account_id).await?;
                    return Err(e);
                }
            };
            email::send_meal_plan_pdf(
                &state,
                email::MealPlan {
                    account_id,
                    client_name: &name,
                    client_email: &to,
                    session_date: session.session.session_date,
                    pdf,
                    serving_size: session.session.serving_size,
                },
            )
            .await
        };

        // Remember the outcome, so the session page can show a failure (and offer
        // a retry) after the chef has left it.
        let mut tx = begin_tenant(&state.pool, account_id).await?;
        sqlx::query(if sent.is_ok() {
            "UPDATE sessions SET pdf_emailed_at = now(), pdf_email_failed_at = NULL,
                    pdf_email_sending_until = NULL
              WHERE id = $1 AND account_id = $2"
        } else {
            "UPDATE sessions SET pdf_email_failed_at = now(), pdf_email_sending_until = NULL
              WHERE id = $1 AND account_id = $2"
        })
        .bind(id)
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        sent.map_err(|e| {
            tracing::error!(error = %e, "[sessions] email-pdf");
            e.to_app_error("meal plan", true)
        })
    })
    .await?;
    Ok(Json(EmailSentResponse {
        success: true,
        sent_to,
        delivery,
    }))
}
