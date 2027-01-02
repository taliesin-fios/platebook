// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Router assembly, mirroring the middleware order in `server/index.js`:
//! /health first (no auth), then security headers (helmet), CORS, body
//! limit, `requireAuth`, routes, a JSON 404 for unknown `/api/*` paths and,
//! when `CLIENT_DIST` is set (production), the React build with an
//! `index.html` fallback for client-side routes.

use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Router, middleware};
use tower::ServiceExt;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::compression::Compression;
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

use crate::auth::require_auth;
use crate::error::AppError;
use crate::routes;
use crate::state::AppState;

/// `express.json({ limit: '10mb' })`
const BODY_LIMIT: usize = 10 * 1024 * 1024;

/// How long a client may take to send its request body.
const BODY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

pub fn build(state: AppState) -> Router {
    crate::config::set_production(state.config.production);

    let origins: Vec<HeaderValue> = state
        .config
        .allowed_origins()
        .iter()
        .filter_map(|o| HeaderValue::from_str(o).ok())
        .collect();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
        .allow_headers([header::CONTENT_TYPE]);

    let api = Router::new()
        .nest("/api/auth", routes::auth::router())
        .nest("/api/clients", routes::clients::router())
        .nest("/api/templates", routes::templates::router())
        .nest("/api/settings", routes::settings::router())
        .nest("/api/public", routes::public::router())
        .nest("/api/onboarding", routes::onboarding::router())
        .nest("/api/sessions", routes::sessions::router())
        .nest("/api/grocery", routes::grocery::item_router())
        .nest("/api/costs", routes::costs::router())
        .nest("/api/home-kitchen", routes::home_kitchen::router())
        .nest("/api/planner", routes::planner::router())
        .nest("/api/recipes", routes::recipes::router())
        .nest("/api/ai", routes::ai::router())
        .nest("/api/intake", routes::intake::router())
        .nest("/api/invoices", routes::invoices::router())
        .nest("/api/quotes", routes::quotes::router())
        .nest("/api/payments", routes::payments::router())
        .fallback(fallback)
        .layer(middleware::from_fn(buffer_body))
        .layer(middleware::from_fn_with_state(state.clone(), require_auth))
        .layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT))
        .layer(cors)
        .layer(middleware::from_fn(
            crate::security_headers::security_headers,
        ))
        .with_state(state);

    // Registered outside every layer so Railway can always reach it.
    Router::new()
        .route("/health", get(routes::health::health))
        .merge(api)
        .layer(CatchPanicLayer::custom(panic_response))
        .layer(TraceLayer::new_for_http())
}

/// A handler that panics answers with the usual JSON 500 instead of
/// dropping the connection (the panic is still logged).
fn panic_response(err: Box<dyn std::any::Any + Send + 'static>) -> Response {
    let detail = err
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| err.downcast_ref::<&str>().copied())
        .unwrap_or("panic");
    tracing::error!("handler panicked: {detail}");
    AppError::internal(detail).into_response()
}

/// Reads the whole request body (up to `BODY_LIMIT`, within
/// `BODY_TIMEOUT`) before the handler runs. `db::Tenant` opens its
/// transaction during extraction, before the body is read, so without this a
/// client that sends headers and then stalls holds a pool connection, and a
/// handful of them lock every account out.
async fn buffer_body(req: Request, next: middleware::Next) -> Response {
    let (parts, body) = req.into_parts();
    let bytes =
        match tokio::time::timeout(BODY_TIMEOUT, axum::body::to_bytes(body, BODY_LIMIT)).await {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(_)) => {
                return AppError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "PAYLOAD_TOO_LARGE",
                    "Request body is too large",
                )
                .into_response();
            }
            Err(_) => {
                return AppError::new(
                    StatusCode::REQUEST_TIMEOUT,
                    "REQUEST_TIMEOUT",
                    "Request body was not received in time",
                )
                .into_response();
            }
        };
    next.run(Request::from_parts(parts, axum::body::Body::from(bytes)))
        .await
}

/// Unknown `/api/*` paths get a JSON 404; anything else is the React app
/// (static file, else `index.html`) when a build directory is configured.
async fn fallback(State(state): State<AppState>, req: Request) -> Response {
    let path = req.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        return AppError::not_found().into_response();
    }
    match &state.config.client_dist {
        Some(dist) => {
            let index = std::path::Path::new(dist).join("index.html");
            // A public page with its own link-preview tags: index.html with
            // them filled in (see page_meta).
            if matches!(*req.method(), Method::GET | Method::HEAD)
                && let Some(meta) = crate::page_meta::for_path(path)
                && let Ok(html) = tokio::fs::read_to_string(&index).await
            {
                return (
                    [
                        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                        (header::CACHE_CONTROL, "no-cache"),
                    ],
                    crate::page_meta::apply(&html, meta),
                )
                    .into_response();
            }
            // ServeDir cannot fail (its error type is `Infallible`): a missing
            // file is a 404 response, not an `Err`. A missing build asset
            // stays a 404 (not index.html): after a deploy, a page or the
            // service worker asking for an old chunk must not get HTML.
            let assets = is_build_asset(path);
            let mut res = if assets {
                let Ok(res) = gzipped(ServeDir::new(dist)).oneshot(req).await;
                res.into_response()
            } else {
                let Ok(res) = gzipped(ServeDir::new(dist).fallback(ServeFile::new(index)))
                    .oneshot(req)
                    .await;
                res.into_response()
            };
            let cache = static_cache_control(assets, res.status());
            res.headers_mut()
                .entry(header::CACHE_CONTROL)
                .or_insert(HeaderValue::from_static(cache));
            res
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Gzips the files `inner` serves for browsers that accept it: the app's
/// script is a third of the size. Pictures and fonts are compressed already.
/// Only these public files: API responses, which hold secrets next to what a
/// visitor typed, stay uncompressed (BREACH).
fn gzipped<S>(inner: S) -> Compression<S, impl Predicate> {
    Compression::new(inner)
        .compress_when(DefaultPredicate::new().and(NotForContentType::const_new("font/")))
}

/// Vite's build output: content-hashed file names under `/assets/`.
fn is_build_asset(path: &str) -> bool {
    path.starts_with("/assets/")
}

/// Hashed build assets never change, so browsers may keep them for a year.
/// Everything else (index.html for every client route, `sw.js`, the web app
/// manifest, icons) is revalidated on each use, so a deploy reaches browsers
/// and the service worker straight away.
fn static_cache_control(build_asset: bool, status: StatusCode) -> &'static str {
    // A 304 refreshes the stored headers, so it must say the same.
    if build_asset && matches!(status, StatusCode::OK | StatusCode::NOT_MODIFIED) {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashed_assets_are_immutable_and_the_rest_revalidates() {
        assert!(is_build_asset("/assets/index-abc123.js"));
        assert!(!is_build_asset("/sw.js"));
        assert!(!is_build_asset("/manifest.webmanifest"));
        assert!(!is_build_asset("/sessions/4"));
        assert_eq!(
            static_cache_control(true, StatusCode::OK),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            static_cache_control(true, StatusCode::NOT_MODIFIED),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            static_cache_control(true, StatusCode::NOT_FOUND),
            "no-cache"
        );
        assert_eq!(static_cache_control(false, StatusCode::OK), "no-cache");
    }
}
