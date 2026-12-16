// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Port of `server/routes/auth.js` (accounts: email + password, magic link).
//!
//! GET  /api/auth/signup          — { open, invite_only }: may a new account be created (SIGNUP_MODE; ?invite=)
//! POST /api/auth/signup          — create an account (+ settings row), sign in
//! POST /api/auth/login           — email + password
//! POST /api/auth/request-link    — email a one-click magic login link
//! GET  /api/auth/verify          — validate magic link, set session cookie, redirect /
//! POST /api/auth/forgot-password — email a password-reset link
//! POST /api/auth/reset-password  — set a new password from a reset token, sign in
//! POST /api/auth/demo           — sign in to the shared demo account (DEMO_MODE)
//! GET  /api/auth/me              — current account (protected)
//! POST /api/auth/logout          — clear session cookie
//! DELETE /api/auth/account       — delete this account and all its data (confirm_email, password)

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use regex::Regex;
use serde::Serialize;
use serde_json::json;
use sqlx::PgConnection;
use ts_rs::TS;

use crate::accounts::{self, AccountRow};
use crate::auth::{self, Account, TokenError, clear_cookie, session_cookie};
use crate::config::SignupMode;
use crate::demo::DEMO_EMAIL;
use crate::email;
use crate::error::{AppError, AppResult, is_unique_violation};
use crate::invites::{self, Refused};
use crate::rate_limit::ClientIp;
use crate::routes::JsonBody;
use crate::state::AppState;

const MIN_PASSWORD: usize = 10;
const MAX_PASSWORD: usize = 200;
pub const BCRYPT_ROUNDS: u32 = 12;
const MAGIC_TTL: Duration = Duration::from_secs(15 * 60);
const RESET_TTL: Duration = Duration::from_secs(30 * 60);

static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("valid regex"));

// A real-looking hash so a login for an unknown email costs the same time
// as a wrong password (no account-enumeration timing signal).
static DUMMY_HASH: LazyLock<String> = LazyLock::new(|| {
    bcrypt::hash("timing-equalizer-not-a-password", BCRYPT_ROUNDS).expect("bcrypt hash")
});

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/signup", get(signup_status).post(signup))
        .route("/login", post(login))
        .route("/request-link", post(request_link))
        .route("/verify", get(verify))
        .route("/forgot-password", post(forgot_password))
        .route("/reset-password", post(reset_password))
        .route("/demo", post(demo_login))
        .route("/me", get(me))
        .route("/logout", post(logout))
        .route("/account", axum::routing::delete(delete_account))
}

fn norm_email(v: &str) -> String {
    v.to_lowercase().trim().to_string()
}

/// GET /api/auth/me, and the body of login, signup and reset-password.
#[derive(Debug, Serialize, TS)]
#[ts(export, rename = "Chef")]
pub struct ChefAccount {
    #[ts(type = "number")]
    pub id: i64,
    pub email: String,
    /// Public booking-link slug (`/book/:slug`).
    pub slug: String,
    pub onboarding_completed: bool,
    /// Whether this server can send email at all (a server-wide setting), so
    /// the app doesn't offer to retry a send that can't work.
    pub email_available: bool,
    /// Only on the shared demo account (`DEMO_MODE`).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub demo: Option<DemoInfo>,
}

/// The demo account's reset schedule, for the in-app banner.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct DemoInfo {
    pub reset_hours: u32,
    /// `YYYY-MM-DD HH:MM:SS` UTC.
    pub next_reset_at: Option<String>,
}

/// GET /api/auth/signup.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct SignupStatus {
    /// Whether `SIGNUP_MODE` lets a new account be created now. With
    /// `SIGNUP_MODE=invite`, whether the `?invite=` token is an open invite.
    pub open: bool,
    /// `SIGNUP_MODE=invite`: sign-up needs a one-time invite link.
    pub invite_only: bool,
    /// Whether "Try the demo" (`POST /api/auth/demo`) is available.
    pub demo: bool,
}

/// POST /api/auth/request-link and /api/auth/forgot-password.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct LinkSentResponse {
    /// The request was handled. Always true, whether or not the account
    /// exists (so the response doesn't reveal it).
    #[ts(type = "true")]
    pub sent: bool,
    /// Whether this server has any email transport. A server-wide setting,
    /// the same for every address, so it reveals nothing about accounts.
    /// When false, no link was or could be emailed.
    pub email_available: bool,
    /// Only in development, when email isn't configured and ALLOW_DEV_LINK=true.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dev_link: Option<String>,
}

fn account_json(state: &AppState, a: &AccountRow) -> ChefAccount {
    ChefAccount {
        id: a.id,
        email: a.email.clone(),
        slug: a.slug.clone(),
        onboarding_completed: a.onboarding_completed_at.is_some(),
        email_available: state.config.email_available(),
        demo: state.demo.is_demo(a.id).then(|| DemoInfo {
            reset_hours: state.config.demo.reset_hours,
            next_reset_at: state
                .demo
                .next_reset()
                .map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string()),
        }),
    }
}

/// A JSON response that also sets the session cookie.
fn signed_in(state: &AppState, status: StatusCode, account: &AccountRow) -> Response {
    let cookie = session_cookie(
        &Account {
            id: account.id,
            email: account.email.clone(),
        },
        &state.config.jwt_secret,
        state.config.production,
    );
    let mut res = (status, Json(account_json(state, account))).into_response();
    res.headers_mut().append(header::SET_COOKIE, cookie);
    res
}

/// Express `res.redirect(path)`: 302 Found.
fn redirect(location: &str) -> Response {
    let mut res = StatusCode::FOUND.into_response();
    res.headers_mut().insert(
        header::LOCATION,
        HeaderValue::from_str(location).expect("ASCII location"),
    );
    res
}

async fn hash_password(password: String) -> AppResult<String> {
    tokio::task::spawn_blocking(move || bcrypt::hash(password, BCRYPT_ROUNDS))
        .await
        .map_err(AppError::internal)?
        .map_err(AppError::internal)
}

/// Verifies against `$2a$`/`$2b$` hashes from bcryptjs as well as our own.
async fn verify_password(password: String, hash: Option<String>) -> bool {
    tokio::task::spawn_blocking(move || {
        let hash = hash.as_deref().unwrap_or(DUMMY_HASH.as_str());
        bcrypt::verify(password, hash).unwrap_or(false)
    })
    .await
    .unwrap_or(false)
}

async fn touch_login(state: &AppState, id: i64) -> AppResult<()> {
    sqlx::query!(
        "UPDATE accounts SET last_login_at = now() WHERE id = $1",
        id
    )
    .execute(&state.pool)
    .await?;
    Ok(())
}

fn email_taken() -> AppError {
    AppError::new(
        StatusCode::CONFLICT,
        "EMAIL_TAKEN",
        "An account with that email already exists. Try signing in.",
    )
}

// ── GET /api/auth/signup ─────────────────────────────────────────────────────
/// `{ open, invite_only, demo }`: whether `SIGNUP_MODE` lets a new account be
/// created now, so the client can hide its sign-up links. In invite mode the
/// client passes the link's `?invite=` token to learn whether it still works.
async fn signup_status(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let mode = state.config.signup_mode;
    let mut conn = state.pool.acquire().await?;
    let open = if mode == SignupMode::Invite {
        let token = q.get("invite").map(String::as_str).unwrap_or("");
        invites::is_open(&mut conn, token).await?
    } else {
        signup_open(mode, &mut conn).await?
    };
    let demo = state.config.demo.enabled && state.demo.account_id().is_some();
    Ok(Json(SignupStatus {
        open,
        invite_only: mode == SignupMode::Invite,
        demo,
    })
    .into_response())
}

/// `first` allows sign-up only while the server has no account at all (the
/// demo account doesn't count). `invite` never allows an open sign-up: each
/// one needs an invite.
async fn signup_open(mode: SignupMode, conn: &mut PgConnection) -> Result<bool, sqlx::Error> {
    Ok(match mode {
        SignupMode::Open => true,
        SignupMode::Closed | SignupMode::Invite => false,
        SignupMode::First => {
            !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM accounts WHERE lower(email) <> $1)",
            )
            .bind(DEMO_EMAIL)
            .fetch_one(conn)
            .await?
        }
    })
}

fn invite_refused(why: Refused) -> AppError {
    match why {
        Refused::NotOpen => AppError::new(
            StatusCode::FORBIDDEN,
            "INVITE_INVALID",
            "This invite link doesn't work any more: it may have been used, revoked or expired. Ask for a new one.",
        ),
        Refused::WrongEmail => AppError::new(
            StatusCode::FORBIDDEN,
            "INVITE_EMAIL_MISMATCH",
            "This invite is for a different email address. Sign up with the address it was sent to.",
        ),
    }
}

fn signup_closed() -> AppError {
    AppError::new(
        StatusCode::FORBIDDEN,
        "SIGNUP_CLOSED",
        "Sign-up is closed on this server. Ask its owner for an account.",
    )
}

// ── POST /api/auth/signup ────────────────────────────────────────────────────
async fn signup(State(state): State<AppState>, ClientIp(ip): ClientIp, body: JsonBody) -> Response {
    if let Err(limited) = state.limits.signup.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    signup_inner(&state, body)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn signup_inner(state: &AppState, body: JsonBody) -> AppResult<Response> {
    let email = norm_email(&body.str("email"));
    let password = body.str("password");
    let business_name: String = body.str("business_name").trim().chars().take(120).collect();

    if !EMAIL_RE.is_match(&email) || email.len() > 254 {
        return Err(AppError::validation("Please enter a valid email address."));
    }
    // JS `.length` counts UTF-16 units; char count is equal for the BMP.
    let len = password.encode_utf16().count();
    if len < MIN_PASSWORD {
        return Err(AppError::validation(format!(
            "Password must be at least {MIN_PASSWORD} characters."
        )));
    }
    if len > MAX_PASSWORD {
        return Err(AppError::validation("Password is too long."));
    }

    let mode = state.config.signup_mode;
    let invite = body.str("invite");
    let mut conn = state.pool.acquire().await?;
    if mode == SignupMode::Invite {
        // Checked again, under a row lock, in the transaction below.
        if !invites::is_open(&mut conn, &invite).await? {
            return Err(invite_refused(Refused::NotOpen));
        }
    } else if !signup_open(mode, &mut conn).await? {
        return Err(signup_closed());
    }
    if accounts::find_by_email(&mut conn, &email).await?.is_some() {
        return Err(email_taken());
    }
    drop(conn);

    let hash = hash_password(password).await?;
    let mut tx = state.pool.begin().await?;
    if mode == SignupMode::First {
        // Two simultaneous first sign-ups: the lock makes the second one see
        // the first account and stop.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('platebook.signup.first'))")
            .execute(&mut *tx)
            .await?;
        if !signup_open(mode, &mut tx).await? {
            return Err(signup_closed());
        }
    }
    let invite_id = if mode == SignupMode::Invite {
        match invites::claim(&mut tx, &invite, &email).await? {
            Ok(id) => Some(id),
            Err(why) => return Err(invite_refused(why)),
        }
    } else {
        None
    };
    let account = match accounts::create_account(&mut tx, &email, Some(&hash), &business_name).await
    {
        Ok(a) => a,
        Err(err) if is_unique_violation(&err) && is_email_conflict(&err) => {
            return Err(email_taken());
        }
        Err(err) => return Err(err.into()),
    };
    if let Some(id) = invite_id {
        invites::mark_used(&mut tx, id, account.id).await?;
    }
    tx.commit().await?;
    touch_login(state, account.id).await?;
    Ok(signed_in(state, StatusCode::CREATED, &account))
}

fn is_email_conflict(err: &sqlx::Error) -> bool {
    matches!(err, sqlx::Error::Database(db) if db.constraint() == Some("accounts_email_lower_key"))
}

// ── POST /api/auth/login ─────────────────────────────────────────────────────
async fn login(State(state): State<AppState>, ClientIp(ip): ClientIp, body: JsonBody) -> Response {
    if let Err(limited) = state.limits.login.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    login_inner(&state, body)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn login_inner(state: &AppState, body: JsonBody) -> AppResult<Response> {
    let email = norm_email(&body.str("email"));
    let password = body.str("password");
    // The demo account has no password and is answered like an unknown one.
    let account = if email.is_empty() || email == DEMO_EMAIL {
        None
    } else {
        let mut conn = state.pool.acquire().await?;
        accounts::find_by_email(&mut conn, &email).await?
    };

    let hash = account.as_ref().and_then(|a| a.password_hash.clone());
    let ok = verify_password(password, hash).await;
    let no_password = account.as_ref().is_some_and(|a| a.password_hash.is_none());
    let Some(account) = account.filter(|a| a.password_hash.is_some() && ok) else {
        return Err(AppError::new(
            StatusCode::UNAUTHORIZED,
            "INVALID_CREDENTIALS",
            if no_password {
                "This account doesn't have a password yet — use \"Email me a sign-in link\" or \"Forgot password\"."
            } else {
                "Incorrect email or password."
            },
        ));
    };

    touch_login(state, account.id).await?;
    Ok(signed_in(state, StatusCode::OK, &account))
}

// ── POST /api/auth/request-link ──────────────────────────────────────────────
async fn request_link(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    body: JsonBody,
) -> Response {
    if let Err(limited) = state.limits.magic_link.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    send_link(&state, body, "magic-login", MAGIC_TTL)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

// ── POST /api/auth/forgot-password ───────────────────────────────────────────
async fn forgot_password(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    body: JsonBody,
) -> Response {
    if let Err(limited) = state.limits.reset.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    send_link(&state, body, "password-reset", RESET_TTL)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

/// Shared body of request-link and forgot-password. Always responds the same
/// way so the response doesn't reveal whether the account exists.
async fn send_link(
    state: &AppState,
    body: JsonBody,
    purpose: &str,
    ttl: Duration,
) -> AppResult<Response> {
    let email = norm_email(&body.str("email"));
    let email_available = state.config.email_available();
    let sent = || {
        Json(LinkSentResponse {
            sent: true,
            email_available,
            dev_link: None,
        })
        .into_response()
    };
    // No transport: nothing to send, so don't look the account up or mint a
    // token (unless the dev-only link echo is on).
    if !email_available && !state.config.expose_dev_link() {
        return Ok(sent());
    }

    // No sign-in or reset links for the demo account.
    let account = if email.is_empty() || email == DEMO_EMAIL {
        None
    } else {
        let mut conn = state.pool.acquire().await?;
        accounts::find_by_email(&mut conn, &email).await?
    };
    let Some(account) = account else {
        return Ok(sent());
    };

    let who = Account {
        id: account.id,
        email: account.email.clone(),
    };
    let token = auth::sign_one_time(&who, purpose, ttl, &state.config.jwt_secret);
    let client_url = &state.config.client_url;
    let magic = purpose == "magic-login";
    let url = if magic {
        format!("{client_url}/api/auth/verify?token={token}")
    } else {
        format!("{client_url}/reset?token={token}")
    };
    // Sent in the background, so neither the response nor its timing (SMTP
    // can take seconds, with a retry) reveals that the account exists. The
    // logged error never includes the link.
    {
        let (state, url, purpose) = (state.clone(), url.clone(), purpose.to_string());
        tokio::spawn(async move {
            let result = if magic {
                email::send_magic_link(&state, account.id, &account.email, &url).await
            } else {
                email::send_password_reset(&state, account.id, &account.email, &url).await
            };
            if let Err(err) = result {
                tracing::error!(error = %err, purpose, "[auth] sending link failed");
            }
        });
    }

    // SEC7: dev link only when explicitly opted in; never in production.
    if state.config.expose_dev_link() {
        return Ok(Json(LinkSentResponse {
            sent: true,
            email_available,
            dev_link: Some(url),
        })
        .into_response());
    }
    Ok(sent())
}

// ── GET /api/auth/verify?token= ──────────────────────────────────────────────
async fn verify(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(token) = q.get("token").filter(|t| !t.is_empty()) else {
        return redirect("/login?error=missing_token");
    };

    let claims = match auth::verify_one_time(token, "magic-login", &state.config.jwt_secret) {
        Ok(c) => c,
        Err(TokenError::Expired) => return redirect("/login?error=expired"),
        Err(TokenError::Invalid) => return redirect("/login?error=invalid_token"),
    };
    match auth::consume_jti(&state.pool, &claims.jti, MAGIC_TTL).await {
        Ok(true) => {}
        Ok(false) => return redirect("/login?error=link_already_used"),
        Err(_) => return redirect("/login?error=invalid_token"),
    }
    // A password reset since the link was sent ends it, like every session.
    match claims.revoked(&state.pool).await {
        Ok(false) => {}
        Ok(true) => return redirect("/login?error=expired"),
        Err(_) => return redirect("/login?error=invalid_token"),
    }

    let result: AppResult<Option<AccountRow>> = async {
        let mut conn = state.pool.acquire().await?;
        Ok(accounts::get_account(&mut conn, claims.account_id.unwrap_or_default()).await?)
    }
    .await;
    let account = match result {
        Ok(Some(a)) => a,
        _ => return redirect("/login?error=invalid_token"),
    };
    if touch_login(&state, account.id).await.is_err() {
        return redirect("/login?error=invalid_token");
    }

    let mut res = redirect("/");
    res.headers_mut().append(
        header::SET_COOKIE,
        session_cookie(
            &Account {
                id: account.id,
                email: account.email,
            },
            &state.config.jwt_secret,
            state.config.production,
        ),
    );
    res
}

// ── POST /api/auth/reset-password ────────────────────────────────────────────
async fn reset_password(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    body: JsonBody,
) -> Response {
    if let Err(limited) = state.limits.reset.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    reset_inner(&state, body)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn reset_inner(state: &AppState, body: JsonBody) -> AppResult<Response> {
    let password = body.str("password");
    let len = password.encode_utf16().count();
    if !(MIN_PASSWORD..=MAX_PASSWORD).contains(&len) {
        return Err(AppError::validation(format!(
            "Password must be at least {MIN_PASSWORD} characters."
        )));
    }

    let claims = match auth::verify_one_time(
        &body.str("token"),
        "password-reset",
        &state.config.jwt_secret,
    ) {
        Ok(c) => c,
        Err(TokenError::Expired) => {
            return Err(AppError::new(
                StatusCode::BAD_REQUEST,
                "TOKEN_EXPIRED",
                "That reset link has expired — request a new one.",
            ));
        }
        Err(TokenError::Invalid) => return Err(invalid_reset()),
    };
    if !auth::consume_jti(&state.pool, &claims.jti, RESET_TTL).await? {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "TOKEN_USED",
            "That reset link was already used — request a new one.",
        ));
    }
    // An older reset link, mailed before the password was last reset, is spent.
    if claims.revoked(&state.pool).await? {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "TOKEN_EXPIRED",
            "That reset link has expired — request a new one.",
        ));
    }

    let mut conn = state.pool.acquire().await?;
    let Some(account) = accounts::get_account(&mut conn, claims.account_id.unwrap_or_default())
        .await?
        .filter(|a| a.email != DEMO_EMAIL)
    else {
        return Err(invalid_reset());
    };
    drop(conn);

    let hash = hash_password(password).await?;
    // Ends every other session (auth::require_auth rejects older cookies);
    // the cookie set below is issued at or after the cutoff.
    let cutoff = auth::revocation_cutoff();
    sqlx::query!(
        "UPDATE accounts SET password_hash = $1, last_login_at = now(), sessions_valid_after = $2
         WHERE id = $3",
        hash,
        cutoff,
        account.id
    )
    .execute(&state.pool)
    .await?;
    Ok(signed_in(state, StatusCode::OK, &account))
}

fn invalid_reset() -> AppError {
    AppError::new(
        StatusCode::BAD_REQUEST,
        "INVALID_TOKEN",
        "That reset link is invalid.",
    )
}

// ── POST /api/auth/demo ──────────────────────────────────────────────────────
/// Signs in to the shared demo account, when the server runs one.
async fn demo_login(State(state): State<AppState>, ClientIp(ip): ClientIp) -> Response {
    if let Err(limited) = state.limits.login.check(&state.limits_pool, &ip).await {
        return limited.into_response();
    }
    demo_inner(&state)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn demo_inner(state: &AppState) -> AppResult<Response> {
    let unavailable = || {
        AppError::new(
            StatusCode::NOT_FOUND,
            "DEMO_UNAVAILABLE",
            "This server doesn't have a demo.",
        )
    };
    let Some(id) = state
        .demo
        .account_id()
        .filter(|_| state.config.demo.enabled)
    else {
        return Err(unavailable());
    };
    let mut conn = state.pool.acquire().await?;
    let account = accounts::get_account(&mut conn, id)
        .await?
        .ok_or_else(unavailable)?;
    drop(conn);
    touch_login(state, account.id).await?;
    Ok(signed_in(state, StatusCode::OK, &account))
}

// ── GET /api/auth/me ─────────────────────────────────────────────────────────
async fn me(State(state): State<AppState>, account: Account) -> AppResult<Response> {
    let mut conn = state.pool.acquire().await?;
    match accounts::get_account(&mut conn, account.id).await? {
        Some(a) => Ok(Json(account_json(&state, &a)).into_response()),
        None => {
            let mut res = AppError::unauthorized("Account not found").into_response();
            res.headers_mut().append(header::SET_COOKIE, clear_cookie());
            Ok(res)
        }
    }
}

// ── DELETE /api/auth/account ─────────────────────────────────────────────────
/// Deletes the signed-in chef's account and all its data, for good. The body
/// confirms it: `confirm_email` must be the account's email, and `password`
/// its password when it has one (accounts that only use sign-in links have
/// none). It checks a password, so it shares login's limit (10 per 15
/// minutes), keyed by account rather than IP: a stolen session cookie can't
/// be used to guess the password, and nobody else's logins are affected.
async fn delete_account(
    State(state): State<AppState>,
    account: Account,
    body: JsonBody,
) -> Response {
    let key = crate::rate_limit::AccountLimits::key(account.id);
    if let Err(limited) = state.limits.login.check(&state.limits_pool, &key).await {
        return limited.into_response();
    }
    delete_account_inner(&state, account, body)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn delete_account_inner(
    state: &AppState,
    account: Account,
    body: JsonBody,
) -> AppResult<Response> {
    if state.demo.is_demo(account.id) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "DEMO_DISABLED",
            "The demo account can't be deleted. It resets itself.",
        ));
    }
    let mut conn = state.pool.acquire().await?;
    let row = accounts::get_account(&mut conn, account.id)
        .await?
        .ok_or_else(|| AppError::unauthorized("Account not found"))?;
    drop(conn);
    let typed = body.trimmed_or_none("confirm_email").unwrap_or_default();
    if !typed.eq_ignore_ascii_case(row.email.trim()) {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "CONFIRMATION_MISMATCH",
            "Type your account email exactly to confirm.",
        ));
    }
    if row.password_hash.is_some() {
        let password = body.text_or_none("password").unwrap_or_default();
        if !verify_password(password, row.password_hash.clone()).await {
            return Err(AppError::new(
                StatusCode::FORBIDDEN,
                "WRONG_PASSWORD",
                "That password isn't right.",
            ));
        }
    }
    accounts::delete_account(&state.pool, account.id).await?;
    tracing::info!(account_id = account.id, "account deleted by its owner");
    let mut res = Json(json!({ "success": true })).into_response();
    res.headers_mut().append(header::SET_COOKIE, clear_cookie());
    Ok(res)
}

// ── POST /api/auth/logout ────────────────────────────────────────────────────
async fn logout() -> Response {
    let mut res = Json(json!({ "success": true })).into_response();
    res.headers_mut().append(header::SET_COOKIE, clear_cookie());
    res
}
