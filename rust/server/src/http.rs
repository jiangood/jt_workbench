use crate::baidu::{token_status, BaiduRemote};
use crate::config::{constant_time_eq, current_password, shanghai_now, Settings};
use crate::reminder::reminder_status;
use axum::extract::State;
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub started_at: Instant,
    pub baidu: Arc<BaiduRemote>,
    pub last_run: Arc<Mutex<Option<Value>>>,
    pub android_upload_lock: Arc<Mutex<()>>,
}

pub(crate) fn json_response(status: StatusCode, value: Value) -> Response {
    let mut resp = Json(value).into_response();
    *resp.status_mut() = status;
    let headers = resp.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "X-Content-Type-Options",
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn health_value(state: &AppState) -> Value {
    let now = shanghai_now();
    json!({
        "ok": true,
        "service": "jt-workbench-worker",
        "version": env!("CARGO_PKG_VERSION"),
        "time": now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        "uptimeSeconds": state.started_at.elapsed().as_secs(),
    })
}

async fn health(State(state): State<AppState>) -> Response {
    json_response(StatusCode::OK, health_value(&state))
}

pub(crate) fn auth_ok(headers: &HeaderMap) -> Result<(), Response> {
    let Some(expected) = current_password() else {
        return Err(json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "error": "未设置服务端访问密码，请在容器环境变量 pwd 中配置",
                "code": "password_not_configured",
            }),
        ));
    };
    let supplied = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            let mut parts = value.trim().splitn(2, ' ');
            let scheme = parts.next()?;
            let token = parts.next()?;
            if scheme.eq_ignore_ascii_case("Bearer") {
                Some(token.trim().to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();
    if constant_time_eq(supplied.as_bytes(), expected.as_bytes()) {
        Ok(())
    } else {
        let mut resp = json_response(StatusCode::UNAUTHORIZED, json!({"error": "unauthorized"}));
        resp.headers_mut()
            .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        Err(resp)
    }
}

async fn get_baidu_config(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = auth_ok(&headers) {
        return resp;
    }
    let settings = match Settings::load(Some(&state.data_dir)) {
        Ok(value) => value,
        Err(err) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": err}));
        }
    };
    let creds = crate::baidu::credentials(&settings);
    let missing = creds.missing_fields();
    json_response(
        StatusCode::OK,
        json!({
            "appKey": creds.app_key,
            "secretKey": creds.secret_key,
            "appName": creds.app_name,
            "configured": missing.is_empty(),
            "missing": missing,
            "updatedAt": shanghai_now().timestamp_millis(),
        }),
    )
}

async fn get_status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = auth_ok(&headers) {
        return resp;
    }
    let settings = match Settings::load(Some(&state.data_dir)) {
        Ok(value) => value,
        Err(err) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": err}));
        }
    };
    let last_run = state.last_run.lock().await.clone();
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "service": "jt-workbench-server",
            "version": env!("CARGO_PKG_VERSION"),
            "time": shanghai_now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
            "uptimeSeconds": state.started_at.elapsed().as_secs(),
            "baidu": token_status(&settings),
            "reminder": reminder_status(&settings),
            "lastRun": last_run,
        }),
    )
}

async fn not_found() -> Response {
    json_response(StatusCode::NOT_FOUND, json!({"error": "not found"}))
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(health))
        .route("/health", get(health))
        .route("/healthz", get(health))
        .route("/api/v1/config/baidu", get(get_baidu_config))
        .route("/api/v1/status", get(get_status))
        .route(
            "/api/v1/apps/android",
            get(crate::apps::get_android_release).put(crate::apps::upload_android_apk),
        )
        .route(
            "/downloads/android/latest.json",
            get(crate::apps::download_android_metadata),
        )
        .route(
            "/downloads/android/latest.apk",
            get(crate::apps::download_android_apk),
        )
        .route(
            "/api/v1/apps/windows",
            get(crate::apps::get_windows_release).put(crate::apps::upload_windows_installer),
        )
        .route(
            "/downloads/windows/latest.json",
            get(crate::apps::download_windows_metadata),
        )
        .route(
            "/downloads/windows/latest.exe",
            get(crate::apps::download_windows_installer),
        )
        .fallback(not_found)
        .with_state(state)
}
