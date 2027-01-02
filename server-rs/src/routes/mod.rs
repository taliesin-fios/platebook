// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

pub mod accountant;
pub mod ai;
pub mod auth;
pub mod clients;
pub mod costs;
pub mod expenses;
pub mod grocery;
pub mod health;
pub mod home_kitchen;
pub mod intake;
pub mod invoice_payment;
pub mod invoices;
pub mod onboarding;
pub mod payments;
pub mod planner;
pub mod pnl;
pub mod public;
pub mod quotes;
pub mod recipes;
pub mod sessions;
pub mod settings;
pub mod templates;

use axum::body::Bytes;
use axum::extract::FromRequest;
use axum::extract::Request;
use rust_decimal::Decimal;
use serde_json::{Map, Value};

use crate::js;

/// Request body as a JSON object, forgiving like `express.json()` + `req.body`:
/// a missing, empty or non-object body is an empty object, so handlers read
/// fields the way the Node routes do (`String(req.body.email || '')`).
pub struct JsonBody(pub Map<String, Value>);

impl<S: Send + Sync> FromRequest<S> for JsonBody {
    type Rejection = crate::error::AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|e| crate::error::AppError::validation(e.body_text()))?;
        let map = match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        };
        Ok(JsonBody(map))
    }
}

impl JsonBody {
    /// `String(req.body[key] || '')`: falsy values become "", others are stringified.
    pub fn str(&self, key: &str) -> String {
        match self.0.get(key) {
            None | Some(Value::Null) | Some(Value::Bool(false)) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) if n.as_f64() == Some(0.0) => String::new(),
            Some(other) => other.to_string(),
        }
    }

    /// The raw value, `None` when the key is absent (`undefined`).
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key)
    }

    /// `req.body[key] !== undefined` (a JSON body can't carry `undefined`,
    /// so present, even as `null`, means defined).
    pub fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    /// `!!req.body[key]`.
    pub fn truthy(&self, key: &str) -> bool {
        self.0.get(key).is_some_and(js::truthy)
    }

    /// The value bound as text: `None` for absent/`null`, else `String(v)`.
    pub fn opt_text(&self, key: &str) -> Option<String> {
        match self.0.get(key) {
            None | Some(Value::Null) => None,
            Some(v) => Some(js::string(v)),
        }
    }

    /// `req.body[key] || null` for a TEXT column.
    pub fn text_or_none(&self, key: &str) -> Option<String> {
        self.0.get(key).filter(|v| js::truthy(v)).map(js::string)
    }

    /// `req.body[key] || ''`.
    pub fn text_or_empty(&self, key: &str) -> String {
        self.text_or_none(key).unwrap_or_default()
    }

    /// `req.body[key]?.trim() || null`.
    pub fn trimmed_or_none(&self, key: &str) -> Option<String> {
        self.opt_text(key)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    /// `req.body[key] || default` for an INTEGER column.
    pub fn i64_or(&self, key: &str, default: i64) -> i64 {
        self.0
            .get(key)
            .filter(|v| js::truthy(v))
            .and_then(|v| {
                let f = js::number(v);
                f.is_finite().then(|| f.round() as i64)
            })
            .unwrap_or(default)
    }

    /// A value bound into an INTEGER column as-is: `None` when absent, `null`,
    /// blank or not a number.
    pub fn opt_i64(&self, key: &str) -> Option<i64> {
        match self.0.get(key) {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(v) => {
                let f = js::number(v);
                f.is_finite().then(|| f.round() as i64)
            }
        }
    }

    /// A value bound into a NUMERIC column as-is (`None` when absent/null/NaN).
    pub fn opt_decimal(&self, key: &str) -> Option<Decimal> {
        match self.0.get(key) {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(v) => js::decimal(js::number(v)),
        }
    }

    /// `req.body[key] || default` for a NUMERIC column.
    pub fn decimal_or(&self, key: &str, default: Decimal) -> Decimal {
        self.0
            .get(key)
            .filter(|v| js::truthy(v))
            .and_then(|v| js::decimal(js::number(v)))
            .unwrap_or(default)
    }

    /// A boolean flag column: `None` when absent, else JS truthiness.
    pub fn opt_flag(&self, key: &str) -> Option<bool> {
        self.0.get(key).map(js::truthy)
    }
}

/// A route `:id` the way SQLite compared it: a non-numeric id matches no row,
/// so it is a 404 rather than a 400.
pub fn parse_id(raw: &str) -> Option<i64> {
    raw.trim().parse::<i64>().ok()
}

/// A body id (`client_id`, `intake_id`, ...) coerced like SQLite did.
pub fn body_id(v: Option<&Value>) -> Option<i64> {
    v.and_then(js::integer)
}

/// Ids from a JSON array, coerced like `Number(x)`; non-integers dropped.
pub fn id_list(v: Option<&Value>) -> Option<Vec<i64>> {
    match v {
        Some(Value::Array(items)) => Some(items.iter().filter_map(js::integer).collect()),
        _ => None,
    }
}

/// Most items a client list field (allergens, dietary styles, …) may hold.
pub const MAX_LIST_ITEMS: usize = 50;
/// Longest item, in characters, in a client list field.
pub const MAX_LIST_ITEM_LEN: usize = 100;

/// A client list field from a request body: absent, `null`, or an array of
/// up to [`MAX_LIST_ITEMS`] strings of up to [`MAX_LIST_ITEM_LEN`] characters.
/// Anything else (a bare string, an object, numbers) is refused, because the
/// client renders these columns with `.map()` and stored garbage breaks pages.
pub fn is_short_string_list(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::Array(items)) => {
            items.len() <= MAX_LIST_ITEMS
                && items.iter().all(|i| {
                    i.as_str()
                        .is_some_and(|s| s.chars().count() <= MAX_LIST_ITEM_LEN)
                })
        }
        Some(_) => false,
    }
}

/// A JSONB value for an array column: `JSON.stringify(v || [])`.
pub fn json_or_empty(v: Option<&Value>) -> Value {
    match v {
        Some(v) if js::truthy(v) => v.clone(),
        _ => Value::Array(vec![]),
    }
}

/// An optional amount from a request body, for a nullable NUMERIC column:
/// `null` or blank text clears it (`Ok(None)`); a JSON number or the text of
/// a plain decimal number (no exponent, no trailing junk) from `min` to `max`
/// is rounded to `dp` decimal places, halves up. Anything else is a 400 that
/// names the field and the range, so a typo is never stored as 0 or NULL.
pub fn opt_bounded_decimal(
    raw: &Value,
    field: &str,
    min: Decimal,
    max: Decimal,
    dp: u32,
) -> Result<Option<Decimal>, crate::error::AppError> {
    let invalid = || {
        crate::error::AppError::validation(format!(
            "{field} must be a number from {min} to {max} (or empty)"
        ))
    };
    let n = match raw {
        Value::Null => return Ok(None),
        Value::String(s) if s.trim().is_empty() => return Ok(None),
        Value::String(s) => {
            let s = s.trim();
            if !s
                .chars()
                .all(|c| c.is_ascii_digit() || c == '.' || c == '-' || c == '+')
            {
                return Err(invalid());
            }
            s.parse::<Decimal>().map_err(|_| invalid())?
        }
        Value::Number(n) => n.as_f64().and_then(js::decimal).ok_or_else(invalid)?,
        _ => return Err(invalid()),
    };
    if n < min || n > max {
        return Err(invalid());
    }
    Ok(Some(n.round_dp_with_strategy(
        dp,
        rust_decimal::RoundingStrategy::MidpointAwayFromZero,
    )))
}

#[cfg(test)]
mod bounded_decimal_tests {
    use super::*;
    use serde_json::json;

    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }

    fn check(v: Value) -> Result<Option<Decimal>, crate::error::AppError> {
        opt_bounded_decimal(&v, "miles_driven", d("0"), d("10000"), 1)
    }

    #[test]
    fn blank_and_null_clear() {
        assert_eq!(check(Value::Null).unwrap(), None);
        assert_eq!(check(json!("")).unwrap(), None);
        assert_eq!(check(json!("  ")).unwrap(), None);
    }

    #[test]
    fn numbers_and_numeric_text_are_rounded_half_up() {
        assert_eq!(check(json!(42)).unwrap(), Some(d("42")));
        assert_eq!(check(json!(12.25)).unwrap(), Some(d("12.3")));
        assert_eq!(check(json!(" 12.34 ")).unwrap(), Some(d("12.3")));
        assert_eq!(check(json!("0.05")).unwrap(), Some(d("0.1")));
        assert_eq!(check(json!(0)).unwrap(), Some(d("0")));
        assert_eq!(check(json!("10000")).unwrap(), Some(d("10000")));
    }

    #[test]
    fn out_of_range_and_junk_are_refused() {
        for bad in [
            json!(-1),
            json!("-0.5"),
            json!(10000.01),
            json!("1e3"),
            json!("12 miles"),
            json!("abc"),
            json!(true),
            json!([1]),
            json!({ "miles": 1 }),
        ] {
            let err = check(bad.clone()).expect_err(&format!("{bad} should be refused"));
            assert!(err.message.contains("miles_driven"), "{}", err.message);
        }
    }
}
