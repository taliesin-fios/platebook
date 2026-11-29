// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! A fake Resend API on 127.0.0.1 for transport tests: `POST /emails` and
//! `GET /domains` answer as the real API does (shapes from Resend's API
//! reference), in a chosen mode. Nothing leaves the machine.

use std::sync::{Arc, Mutex};

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use chef_server::config::{Config, EmailProvider};
use serde_json::{Value, json};
use tokio::net::TcpListener;

pub const KEY: &str = "re_test_key";

#[derive(Clone, Copy, Debug)]
pub enum Mode {
    /// 200 `{ "id": … }`.
    Accept,
    /// 403: the sender domain isn't verified.
    DomainNotVerified,
    /// 422: a bad recipient.
    InvalidRecipient,
    /// 500 for the first `n` requests, then accept.
    ServerErrorThenAccept(usize),
    /// 500 to everything.
    ServerError,
    /// 429 `daily_quota_exceeded`.
    DailyQuota,
    /// `GET /domains` answers like a sending-only key (401 restricted_api_key).
    SendingOnlyKey,
}

/// One request as the fake received it.
#[derive(Clone, Debug)]
pub struct Received {
    pub authorization: String,
    pub idempotency_key: String,
    pub body: Value,
}

#[derive(Clone)]
pub struct FakeResend {
    pub base: String,
    pub requests: Arc<Mutex<Vec<Received>>>,
    /// Domains `GET /domains` lists: (name, status).
    pub domains: Arc<Mutex<Vec<(String, String)>>>,
    mode: Arc<Mutex<Mode>>,
}

fn api_error(status: StatusCode, name: &str, message: &str) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(json!({ "statusCode": status.as_u16(), "name": name, "message": message })),
    )
}

fn key_ok(headers: &HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok()) == Some(&format!("Bearer {KEY}"))
}

async fn emails(
    State(f): State<FakeResend>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let n = {
        let mut reqs = f.requests.lock().unwrap();
        reqs.push(Received {
            authorization: headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_string(),
            idempotency_key: headers
                .get("idempotency-key")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_string(),
            body,
        });
        reqs.len()
    };
    if !key_ok(&headers) {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "validation_error",
            "API key is invalid",
        );
    }
    let mode = *f.mode.lock().unwrap();
    match mode {
        Mode::Accept | Mode::SendingOnlyKey => {}
        Mode::ServerErrorThenAccept(k) if n > k => {}
        Mode::ServerErrorThenAccept(_) | Mode::ServerError => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "application_error",
                "An unexpected error occurred.",
            );
        }
        Mode::DomainNotVerified => {
            return api_error(
                StatusCode::FORBIDDEN,
                "validation_error",
                "The chef.example domain is not verified. Please, add and verify your domain.",
            );
        }
        Mode::InvalidRecipient => {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation_error",
                "Invalid `to` field.",
            );
        }
        Mode::DailyQuota => {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "daily_quota_exceeded",
                "You have exceeded your daily email sending quota.",
            );
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "id": format!("49a3999c-0000-4000-8000-{n:012}") })),
    )
}

async fn domains(State(f): State<FakeResend>, headers: HeaderMap) -> (StatusCode, Json<Value>) {
    if !key_ok(&headers) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "validation_error",
            "API key is invalid",
        );
    }
    if let Mode::SendingOnlyKey = *f.mode.lock().unwrap() {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "restricted_api_key",
            "This API key is restricted to only send emails.",
        );
    }
    let data: Vec<Value> = f
        .domains
        .lock()
        .unwrap()
        .iter()
        .map(|(name, status)| json!({ "id": "d91cd9bd", "name": name, "status": status, "region": "us-east-1" }))
        .collect();
    (
        StatusCode::OK,
        Json(json!({ "object": "list", "has_more": false, "data": data })),
    )
}

impl FakeResend {
    pub async fn start(mode: Mode) -> FakeResend {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = FakeResend {
            base: format!("http://{}", listener.local_addr().unwrap()),
            requests: Arc::default(),
            domains: Arc::new(Mutex::new(vec![(
                "chef.example".to_string(),
                "verified".to_string(),
            )])),
            mode: Arc::new(Mutex::new(mode)),
        };
        let app = Router::new()
            .route("/emails", post(emails))
            .route("/domains", get(domains))
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    pub fn set_mode(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }

    pub fn requests(&self) -> Vec<Received> {
        self.requests.lock().unwrap().clone()
    }

    /// `base` pointed at this fake with a valid key and a verified sender.
    pub fn config(&self, base: Config) -> Config {
        Config {
            email_provider: EmailProvider::Resend,
            resend_api_key: KEY.into(),
            resend_api_base: self.base.clone(),
            email_from: "Platebook <mail@chef.example>".into(),
            email_capture: false,
            ..base
        }
    }
}
