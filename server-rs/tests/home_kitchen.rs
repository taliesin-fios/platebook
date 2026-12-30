// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Home kitchen limits: the `home_kitchen` setting, sessions' `meals_served`
//! and `prepared_at_home`, and GET /api/home-kitchen/summary (meals of
//! sessions made in the home kitchen, by day and Monday-to-Sunday week in the
//! account's time zone, and the year's sales as Profit & Loss counts them).
//! Cross-account checks are in `tenancy.rs`.

mod common;

use axum::http::StatusCode;
use chef_server::db::MIGRATOR;
use common::{Chef, app};
use serde_json::{Value, json};
use sqlx::PgPool;

async fn chef(pool: &PgPool, name: &str) -> Chef {
    Chef::new(pool, &app(pool.clone()), name).await
}

async fn client(c: &Chef) -> i64 {
    let r = c.post("/api/clients", json!({ "name": "Mo" })).await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    r.body["id"].as_i64().unwrap()
}

/// A session for `client` with the given body fields; returns its id.
async fn session(c: &Chef, client: i64, fields: Value) -> i64 {
    let mut body = json!({ "client_id": client });
    for (k, v) in fields.as_object().unwrap() {
        body[k] = v.clone();
    }
    let r = c.post("/api/sessions", body).await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.body);
    r.body["id"].as_i64().unwrap()
}

async fn set_status(pool: &PgPool, id: i64, status: &str) {
    sqlx::query("UPDATE sessions SET status = $2 WHERE id = $1")
        .bind(id)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
}

/// Limits turned on (test figures; the app's own prefill lives in the client).
fn limits_on() -> Value {
    json!({ "enabled": true, "meals_per_day": 30, "meals_per_week": 90, "annual_sales": 110442 })
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn home_kitchen_setting_is_off_until_turned_on_and_validated(pool: PgPool) {
    let c = chef(&pool, "Home Kitchen").await;
    let s = c.get("/api/settings").await.body;
    assert_eq!(s["home_kitchen"], Value::Null, "off by default");

    let on = c
        .put("/api/settings", json!({ "home_kitchen": limits_on() }))
        .await;
    assert_eq!(on.status, StatusCode::OK, "{}", on.body);
    assert_eq!(
        on.body["home_kitchen"],
        json!({ "enabled": true, "meals_per_day": 30, "meals_per_week": 90, "annual_sales": 110442.0 })
    );

    // Bad limits are refused and change nothing.
    for bad in [
        json!({ "enabled": true, "meals_per_day": 0, "meals_per_week": 90, "annual_sales": 1 }),
        json!({ "enabled": true, "meals_per_day": 3.5, "meals_per_week": 90, "annual_sales": 1 }),
        json!({ "enabled": true, "meals_per_day": 30, "meals_per_week": 90 }),
        json!({ "enabled": true, "meals_per_day": 30, "meals_per_week": 90, "annual_sales": -1 }),
        json!({ "enabled": "yes" }),
        json!("on"),
    ] {
        let r = c.put("/api/settings", json!({ "home_kitchen": bad })).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
    }
    assert_eq!(
        c.get("/api/settings").await.body["home_kitchen"]["meals_per_day"],
        30
    );

    // Saving the whole settings page back (as the Settings page does) works.
    let mut page = c.get("/api/settings").await.body;
    page["home_kitchen"]["meals_per_week"] = json!(80);
    for k in ["slug", "account_email", "ai_configured", "mileage_years"] {
        page.as_object_mut().unwrap().remove(k);
    }
    let saved = c.put("/api/settings", page).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert_eq!(saved.body["home_kitchen"]["meals_per_week"], 80);

    // Turning it off keeps the numbers for next time; null clears them.
    let off = c
        .put(
            "/api/settings",
            json!({ "home_kitchen": { "enabled": false, "meals_per_day": 30, "meals_per_week": 80,
                                      "annual_sales": 110442 } }),
        )
        .await;
    assert_eq!(off.status, StatusCode::OK, "{}", off.body);
    assert_eq!(off.body["home_kitchen"]["enabled"], false);
    assert_eq!(off.body["home_kitchen"]["meals_per_week"], 80);
    let summary = c.get("/api/home-kitchen/summary").await.body;
    assert_eq!(summary["enabled"], false, "{summary}");
    assert_eq!(summary["limits"]["meals_per_week"], 80);
    let cleared = c
        .put("/api/settings", json!({ "home_kitchen": null }))
        .await;
    assert_eq!(cleared.body["home_kitchen"], Value::Null);
    // Other settings saves leave it alone.
    c.put("/api/settings", json!({ "home_kitchen": limits_on() }))
        .await;
    c.put("/api/settings", json!({ "business_name": "Renamed" }))
        .await;
    assert_eq!(
        c.get("/api/settings").await.body["home_kitchen"]["enabled"],
        true
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn sessions_record_meals_served(pool: PgPool) {
    let c = chef(&pool, "Meals Kitchen").await;
    let cid = client(&c).await;
    let id = session(
        &c,
        cid,
        json!({ "session_date": "2026-12-30", "serving_size": 4, "meals_served": 20,
                "repeat_every_weeks": 1 }),
    )
    .await;
    let url = format!("/api/sessions/{id}");
    assert_eq!(c.get(&url).await.body["meals_served"], 20);
    for bad in [
        json!(1001),
        json!(-1),
        json!(2.5),
        json!("twenty"),
        json!(true),
    ] {
        let r = c.put(&url, json!({ "meals_served": bad })).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
        assert!(
            r.body["error"].as_str().unwrap().contains("meals_served"),
            "{}",
            r.body
        );
    }
    let r = c
        .post(
            "/api/sessions",
            json!({ "client_id": cid, "meals_served": 2000 }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(c.get(&url).await.body["meals_served"], 20);
    let r = c.put(&url, json!({ "meals_served": "24" })).await;
    assert_eq!(r.body["meals_served"], 24);
    // Other edits leave it; blank clears it.
    let r = c.put(&url, json!({ "service_fee": 300 })).await;
    assert_eq!(r.body["meals_served"], 24);

    // Duplicates and repeats keep the meal count.
    let copy = c
        .post(&format!("{url}/clone"), json!({ "days_offset": 7 }))
        .await;
    assert_eq!(copy.status, StatusCode::CREATED, "{}", copy.body);
    assert_eq!(copy.body["meals_served"], 24);
    let done = c.post(&format!("{url}/complete"), json!({})).await;
    let next = done.body["next_session_id"]
        .as_i64()
        .expect("repeat booked");
    assert_eq!(
        c.get(&format!("/api/sessions/{next}")).await.body["meals_served"],
        24
    );

    let r = c.put(&url, json!({ "meals_served": "" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["meals_served"], Value::Null);
    let none = session(&c, cid, json!({ "session_date": "2026-12-30" })).await;
    assert_eq!(
        c.get(&format!("/api/sessions/{none}")).await.body["meals_served"],
        Value::Null
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn sessions_record_made_in_my_home_kitchen(pool: PgPool) {
    let c = chef(&pool, "Flag Kitchen").await;
    let cid = client(&c).await;
    // Not sent: not marked either way (NULL), like every older session.
    let plain = session(&c, cid, json!({ "session_date": "2026-12-30" })).await;
    assert_eq!(
        c.get(&format!("/api/sessions/{plain}")).await.body["prepared_at_home"],
        Value::Null
    );
    let id = session(
        &c,
        cid,
        json!({ "session_date": "2026-12-30", "prepared_at_home": true,
                "repeat_every_weeks": 2 }),
    )
    .await;
    let url = format!("/api/sessions/{id}");
    assert_eq!(c.get(&url).await.body["prepared_at_home"], 1);
    for bad in [json!("yes"), json!(2), json!(0.5), json!([true])] {
        let r = c.put(&url, json!({ "prepared_at_home": bad })).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
        assert_eq!(r.body["code"], "VALIDATION_ERROR");
        assert!(
            r.body["error"]
                .as_str()
                .unwrap()
                .contains("prepared_at_home"),
            "{}",
            r.body
        );
    }
    let r = c
        .post(
            "/api/sessions",
            json!({ "client_id": cid, "prepared_at_home": "home" }),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST, "{}", r.body);
    assert_eq!(c.get(&url).await.body["prepared_at_home"], 1);
    // Other edits leave it alone.
    let r = c.put(&url, json!({ "service_fee": 300 })).await;
    assert_eq!(r.body["prepared_at_home"], 1);

    // Duplicates and repeats keep the mark.
    let copy = c
        .post(&format!("{url}/clone"), json!({ "days_offset": 7 }))
        .await;
    assert_eq!(copy.status, StatusCode::CREATED, "{}", copy.body);
    assert_eq!(copy.body["prepared_at_home"], 1);
    let done = c.post(&format!("{url}/complete"), json!({})).await;
    let next = done.body["next_session_id"]
        .as_i64()
        .expect("repeat booked");
    assert_eq!(
        c.get(&format!("/api/sessions/{next}")).await.body["prepared_at_home"],
        1
    );
    // A session cooked in a client's kitchen copies as one, and an unmarked
    // one stays unmarked.
    let r = c.put(&url, json!({ "prepared_at_home": false })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.body["prepared_at_home"], 0);
    let copy = c
        .post(&format!("{url}/clone"), json!({ "days_offset": 1 }))
        .await;
    assert_eq!(copy.body["prepared_at_home"], 0);
    let copy = c
        .post(
            &format!("/api/sessions/{plain}/clone"),
            json!({ "days_offset": 1 }),
        )
        .await;
    assert_eq!(copy.body["prepared_at_home"], Value::Null);
    // null clears it back to not marked; 1 / 0 work too.
    let r = c.put(&url, json!({ "prepared_at_home": null })).await;
    assert_eq!(r.body["prepared_at_home"], Value::Null);
    let r = c.put(&url, json!({ "prepared_at_home": 1 })).await;
    assert_eq!(r.body["prepared_at_home"], 1);
    // It shows in the sessions list too.
    let list = c.get("/api/sessions").await.body;
    let row = list
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id)
        .expect("listed");
    assert_eq!(row["prepared_at_home"], 1);
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn summary_counts_meals_by_day_and_monday_to_sunday_week(pool: PgPool) {
    let c = chef(&pool, "Week Kitchen").await;
    c.put("/api/settings", json!({ "home_kitchen": limits_on() }))
        .await;
    let cid = client(&c).await;
    // A session made in the home kitchen on `date` with the given fields.
    let home = |date: &str, fields: Value| {
        let mut body = json!({ "session_date": date, "prepared_at_home": true });
        for (k, v) in fields.as_object().unwrap() {
            body[k] = v.clone();
        }
        session(&c, cid, body)
    };
    // 2026-12-30 is a Wednesday: its week is Mon 12-28 to Sun 2027-01-03.
    home("2026-12-27", json!({ "serving_size": 4 })).await; // Sunday before
    home("2026-12-28", json!({ "meals_served": 10 })).await; // Monday
    home("2026-12-30", json!({ "serving_size": 6 })).await; // servings count
    let twelve = home(
        "2026-12-30",
        json!({ "serving_size": 2, "meals_served": 12 }),
    )
    .await;
    let cancelled = home("2026-12-30", json!({ "meals_served": 50 })).await;
    set_status(&pool, cancelled, "Cancelled").await;
    let completed = home("2027-01-03", json!({ "meals_served": 5 })).await;
    set_status(&pool, completed, "Completed").await; // done still counts
    home(
        "2027-01-03",
        json!({ "serving_size": 3, "meals_served": 0 }),
    )
    .await;
    home("2027-01-04", json!({ "meals_served": 7 })).await; // next Monday
    session(
        &c,
        cid,
        json!({ "meals_served": 99, "prepared_at_home": true }),
    )
    .await; // no date
    // Cooked in a client's kitchen, or not marked either way: not counted.
    session(
        &c,
        cid,
        json!({ "session_date": "2026-12-30", "meals_served": 40, "prepared_at_home": false }),
    )
    .await;
    let unmarked = session(
        &c,
        cid,
        json!({ "session_date": "2026-12-30", "meals_served": 40 }),
    )
    .await;
    session(
        &c,
        cid,
        json!({ "session_date": "2026-12-29", "serving_size": 8, "prepared_at_home": null }),
    )
    .await;

    let r = c.get("/api/home-kitchen/summary?date=2026-12-30").await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    let s = r.body;
    assert_eq!(s["enabled"], true);
    assert_eq!(s["date"], "2026-12-30");
    assert_eq!(s["week_start"], "2026-12-28");
    assert_eq!(s["week_end"], "2027-01-03");
    assert_eq!(
        s["day_meals"], 18,
        "6 servings + 12 meals, not the cancelled 50 or the 40s made elsewhere or unmarked: {s}"
    );
    assert_eq!(s["week_meals"], 33, "10 + 18 + 5 + 0: {s}");
    assert_eq!(s["week_unmarked"], 2, "the two sessions not marked: {s}");
    assert_eq!(s["year"], 2026);
    assert_eq!(s["limits"]["meals_per_day"], 30);

    // Leaving out the session being edited.
    let s = c
        .get(&format!(
            "/api/home-kitchen/summary?date=2026-12-30&exclude_session={twelve}"
        ))
        .await
        .body;
    assert_eq!(s["day_meals"], 6, "{s}");
    assert_eq!(s["week_meals"], 21, "{s}");
    let s = c
        .get(&format!(
            "/api/home-kitchen/summary?date=2026-12-30&exclude_session={unmarked}"
        ))
        .await
        .body;
    assert_eq!(s["week_unmarked"], 1, "{s}");

    // Sunday is the last day of the same week; Monday starts the next.
    let sun = c
        .get("/api/home-kitchen/summary?date=2027-01-03")
        .await
        .body;
    assert_eq!(
        (sun["day_meals"].as_i64(), sun["week_meals"].as_i64()),
        (Some(5), Some(33))
    );
    assert_eq!(sun["year"], 2027);
    let mon = c
        .get("/api/home-kitchen/summary?date=2027-01-04")
        .await
        .body;
    assert_eq!(mon["week_start"], "2027-01-04");
    assert_eq!(
        (
            mon["day_meals"].as_i64(),
            mon["week_meals"].as_i64(),
            mon["week_unmarked"].as_i64()
        ),
        (Some(7), Some(7), Some(0))
    );
    let before = c
        .get("/api/home-kitchen/summary?date=2026-12-27")
        .await
        .body;
    assert_eq!(before["week_start"], "2026-12-21");
    assert_eq!(before["week_meals"], 4);

    // Cancelling a session takes its meals off.
    set_status(&pool, twelve, "Cancelled").await;
    let s = c
        .get("/api/home-kitchen/summary?date=2026-12-30")
        .await
        .body;
    assert_eq!(s["day_meals"], 6);

    // Marking a past session adds it; unticking takes it off again.
    let url = format!("/api/sessions/{unmarked}");
    let r = c.put(&url, json!({ "prepared_at_home": true })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    let s = c
        .get("/api/home-kitchen/summary?date=2026-12-30")
        .await
        .body;
    assert_eq!(
        (s["day_meals"].as_i64(), s["week_unmarked"].as_i64()),
        (Some(46), Some(1))
    );
    c.put(&url, json!({ "prepared_at_home": false })).await;
    let s = c
        .get("/api/home-kitchen/summary?date=2026-12-30")
        .await
        .body;
    assert_eq!(
        (s["day_meals"].as_i64(), s["week_unmarked"].as_i64()),
        (Some(6), Some(1))
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn summary_today_is_the_account_time_zones_today(pool: PgPool) {
    // UTC+14 and UTC-11: 25 hours apart, so their dates always differ.
    let c = chef(&pool, "Island Kitchen").await;
    c.put("/api/settings", json!({ "home_kitchen": limits_on() }))
        .await;
    let cid = client(&c).await;
    let local_today = |tz: &'static str| {
        let pool = pool.clone();
        async move {
            let d: chrono::NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
                .bind(tz)
                .fetch_one(&pool)
                .await
                .unwrap();
            d.format("%Y-%m-%d").to_string()
        }
    };
    let east = local_today("Pacific/Kiritimati").await;
    let west = local_today("Pacific/Pago_Pago").await;
    assert_ne!(east, west);
    session(
        &c,
        cid,
        json!({ "session_date": east, "meals_served": 11, "prepared_at_home": true }),
    )
    .await;
    session(
        &c,
        cid,
        json!({ "session_date": west, "meals_served": 3, "prepared_at_home": true }),
    )
    .await;

    for (tz, today, meals) in [
        ("Pacific/Kiritimati", "east", 11),
        ("Pacific/Pago_Pago", "west", 3),
    ] {
        let set = c.put("/api/settings", json!({ "timezone": tz })).await;
        assert_eq!(set.status, StatusCode::OK, "{}", set.body);
        let expected = local_today(tz).await;
        let s = c.get("/api/home-kitchen/summary").await.body;
        assert_eq!(s["date"], expected, "{tz}: {s}");
        assert_eq!(
            s["date"],
            json!(if today == "east" { &east } else { &west }),
            "{tz}"
        );
        assert_eq!(s["day_meals"], meals, "{tz}: {s}");
    }
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn summary_sales_are_profit_and_loss_revenue(pool: PgPool) {
    let c = chef(&pool, "Sales Kitchen").await;
    c.put(
        "/api/settings",
        json!({ "timezone": "America/Los_Angeles", "home_kitchen": limits_on() }),
    )
    .await;
    let cid = client(&c).await;
    for (status, paid_at, deleted, subtotal) in [
        ("paid", "2024-04-01 03:00:00+00", false, 100), // March 31 locally
        ("paid", "2025-01-01 05:00:00+00", false, 250), // still 2024 locally
        ("paid", "2024-01-01 07:00:00+00", false, 1000), // 2023 locally
        ("paid", "2024-06-01 12:00:00+00", true, 1000), // deleted
        ("void", "2024-06-02 12:00:00+00", false, 1000),
        ("sent", "2024-06-03 12:00:00+00", false, 1000),
    ] {
        let inv = c
            .post(
                "/api/invoices",
                json!({ "client_id": cid, "status": "sent",
                        "line_items": [{ "quantity": 1, "unit_price": subtotal }] }),
            )
            .await;
        sqlx::query(
            "UPDATE invoices SET status = $2, paid_at = $3::timestamptz, subtotal = $4,
                    tax_amount = 9, total = $4 + 9,
                    deleted_at = CASE WHEN $5 THEN now() END
              WHERE id = $1",
        )
        .bind(inv.body["id"].as_i64().unwrap())
        .bind(status)
        .bind(paid_at)
        .bind(rust_decimal::Decimal::from(subtotal))
        .bind(deleted)
        .execute(&pool)
        .await
        .unwrap();
    }
    for year in [2023, 2024, 2025] {
        let pnl = c.get(&format!("/api/costs/pnl?year={year}")).await.body;
        let s = c
            .get(&format!("/api/home-kitchen/summary?date={year}-06-15"))
            .await
            .body;
        assert_eq!(s["year"], year);
        assert_eq!(
            s["year_sales"], pnl["totals"]["revenue"],
            "{year}: {s} vs {pnl}"
        );
    }
    let s = c
        .get("/api/home-kitchen/summary?date=2024-06-15")
        .await
        .body;
    assert_eq!(
        s["year_sales"], 350.0,
        "sales tax and unpaid invoices left out: {s}"
    );
}

#[sqlx::test(migrator = "MIGRATOR")]
async fn summary_refuses_bad_dates_and_unknown_sessions(pool: PgPool) {
    let c = chef(&pool, "Plain Kitchen").await;
    let s = c.get("/api/home-kitchen/summary").await;
    assert_eq!(s.status, StatusCode::OK, "{}", s.body);
    assert_eq!(s.body["enabled"], false, "off until turned on");
    assert_eq!(s.body["limits"], Value::Null);
    assert_eq!(s.body["day_meals"], 0);
    for bad in [
        "2026-13-01",
        "12/30/2026",
        "2026-1-5",
        "1999-12-31",
        "today",
    ] {
        let r = c
            .get(&format!("/api/home-kitchen/summary?date={bad}"))
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.body);
    }
    for bad in ["abc", "999999"] {
        let r = c
            .get(&format!("/api/home-kitchen/summary?exclude_session={bad}"))
            .await;
        assert_eq!(r.status, StatusCode::NOT_FOUND, "{bad}: {}", r.body);
    }
    let anon = common::get("/api/home-kitchen/summary").send(&c.app).await;
    assert_eq!(anon.status, StatusCode::UNAUTHORIZED);
}
