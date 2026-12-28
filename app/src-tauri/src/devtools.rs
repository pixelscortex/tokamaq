use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq as _;
use tauri::{AppHandle, Manager, ipc::Channel};
use tokio::sync::oneshot;

use crate::devtools_capture::capture_window_png;

const MAX_UI_EVENTS: usize = 1_000;
const RPC_TIMEOUT_SECS: u64 = 12;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevtoolsCommand {
    pub id: u64,
    pub method: String,
    pub payload: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiEventInput {
    pub kind: String,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub op_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub status: Option<u16>,
    #[serde(default)]
    pub duration_ms: Option<f64>,
    #[serde(default)]
    pub detail: Option<Value>,
    #[serde(default)]
    pub stack: Option<String>,
    #[serde(default)]
    pub plugin: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredUiEvent {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub source: &'static str,
    pub kind: String,
    pub level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingOp {
    op_id: String,
    started_at_ms: u64,
    region: Option<String>,
    name: String,
    detail: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiContextSummary {
    pub pathname: Option<String>,
    pub server_name: Option<String>,
    pub server_kind: Option<String>,
    pub connection_state: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevtoolsStatus {
    pub enabled: bool,
    pub url: Option<String>,
    pub discovery_path: Option<String>,
    pub webview_connected: bool,
}

struct Shared {
    app: AppHandle,
    enabled: AtomicBool,
    token: String,
    url: RwLock<Option<String>>,
    discovery_path: RwLock<Option<PathBuf>>,
    channel: Mutex<Option<Channel<DevtoolsCommand>>>,
    next_rpc: AtomicU64,
    replies: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_seq: AtomicU64,
    dropped: AtomicU64,
    events: RwLock<VecDeque<StoredUiEvent>>,
    pending_ops: RwLock<BTreeMap<String, PendingOp>>,
    last_heartbeat_ms: AtomicU64,
    context: RwLock<UiContextSummary>,
}

pub struct Devtools(Arc<Shared>);

impl Devtools {
    pub fn start(app: &AppHandle) -> Self {
        if let Some(dir) = discovery_dir() {
            tokamaq_telemetry::set_dir(dir.join("telemetry"));
        }
        let disabled_env = std::env::var("TOKAMAQ_DEVTOOLS")
            .ok()
            .is_some_and(|v| matches!(v.trim(), "0" | "false" | "off"));
        let shared = Arc::new(Shared {
            app: app.clone(),
            enabled: AtomicBool::new(!disabled_env),
            token: random_hex_32(),
            url: RwLock::new(None),
            discovery_path: RwLock::new(None),
            channel: Mutex::new(None),
            next_rpc: AtomicU64::new(1),
            replies: Mutex::new(HashMap::new()),
            next_seq: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            events: RwLock::new(VecDeque::with_capacity(256)),
            pending_ops: RwLock::new(BTreeMap::new()),
            last_heartbeat_ms: AtomicU64::new(0),
            context: RwLock::new(UiContextSummary::default()),
        });
        if !disabled_env {
            spawn_server(shared.clone());
        }
        Self(shared)
    }

    pub fn cleanup(&self) {
        if let Ok(guard) = self.0.discovery_path.read()
            && let Some(path) = guard.as_ref()
        {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn spawn_server(shared: Arc<Shared>) {
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::bind("127.0.0.1:0").await else {
            tokamaq_telemetry::tracing::warn!("devtools could not bind loopback listener");
            return;
        };
        let Ok(addr) = listener.local_addr() else {
            return;
        };
        let url = format!("http://{addr}");
        if let Ok(mut guard) = shared.url.write() {
            *guard = Some(url.clone());
        }
        if let Some(path) = write_discovery(&url, &shared.token)
            && let Ok(mut guard) = shared.discovery_path.write()
        {
            *guard = Some(path);
        }
        tokamaq_telemetry::tracing::info!(url = %url, "devtools bridge listening");
        let router = build_router(shared);
        let _ = axum::serve(listener, router).await;
    });
}

fn build_router(shared: Arc<Shared>) -> Router {
    Router::new()
        .route("/health", get(http_health))
        .route("/events", get(http_events))
        .route("/export", get(http_export))
        .route("/explain", get(http_explain))
        .route("/ui/snapshot", post(http_ui_snapshot))
        .route("/ui/query", post(http_ui_query))
        .route("/ui/act", post(http_ui_act))
        .route("/ui/navigate", post(http_ui_navigate))
        .route("/ui/capture", get(http_ui_capture))
        .with_state(shared)
}

fn unauthorized_response(shared: &Shared, headers: &HeaderMap) -> Option<Response> {
    if !shared.enabled.load(Ordering::Relaxed) {
        return Some(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "ok": false, "error": "DevTools bridge is disabled in Settings." })),
            )
                .into_response(),
        );
    }
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    if !bool::from(bearer.as_bytes().ct_eq(shared.token.as_bytes())) {
        return Some(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "ok": false, "error": "Valid bearer token required." })),
            )
                .into_response(),
        );
    }
    None
}

async fn http_health(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    let now = now_ms();
    let hb = shared.last_heartbeat_ms.load(Ordering::Relaxed);
    let webview_connected = shared.channel.lock().map(|g| g.is_some()).unwrap_or(false);
    let pending_ops = shared.pending_ops.read().map(|g| g.len()).unwrap_or(0);
    let event_count = shared.events.read().map(|g| g.len()).unwrap_or(0);
    let context = shared.context.read().map(|g| g.clone()).unwrap_or_default();
    Json(json!({
        "ok": true,
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "enabled": shared.enabled.load(Ordering::Relaxed),
        "webviewConnected": webview_connected,
        "lastHeartbeatMs": (hb > 0).then_some(hb),
        "heartbeatAgeMs": (hb > 0).then(|| now.saturating_sub(hb)),
        "pendingOps": pending_ops,
        "eventCount": event_count,
        "context": context,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct EventsQuery {
    after: Option<u64>,
    limit: Option<usize>,
    source: Option<String>,
}

async fn http_events(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    let after = q.after.unwrap_or(0);
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let source = q.source.as_deref().unwrap_or("all");

    let ui_events: Vec<StoredUiEvent> = if source == "rust" {
        Vec::new()
    } else {
        shared
            .events
            .read()
            .map(|guard| {
                guard
                    .iter()
                    .filter(|ev| ev.seq > after)
                    .take(limit)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };
    let rust_page = if source == "ui" {
        None
    } else {
        Some(tokamaq_telemetry::query_events(after, limit, None, None))
    };

    Json(json!({
        "ok": true,
        "uiEvents": ui_events,
        "uiDropped": shared.dropped.load(Ordering::Relaxed),
        "uiLatestSeq": shared.next_seq.load(Ordering::Relaxed),
        "rust": rust_page,
    }))
    .into_response()
}

async fn http_export(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    let bytes = tokio::task::spawn_blocking(move || {
        let ui = shared
            .events
            .read()
            .map(|events| tokamaq_telemetry::recent_jsonl(&events, tokamaq_telemetry::EXPORT_BYTES))
            .unwrap_or_default();
        let mut bytes = tokamaq_telemetry::export_jsonl(tokamaq_telemetry::EXPORT_BYTES - ui.len());
        bytes.extend(ui);
        bytes
    })
    .await
    .unwrap_or_default();
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response()
}

#[derive(Deserialize)]
struct ExplainQuery {
    region: Option<String>,
}

async fn http_explain(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Query(q): Query<ExplainQuery>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    let now = now_ms();
    let hb = shared.last_heartbeat_ms.load(Ordering::Relaxed);
    let webview_connected = shared.channel.lock().map(|g| g.is_some()).unwrap_or(false);
    let context = shared.context.read().map(|g| g.clone()).unwrap_or_default();
    let pending: Vec<Value> = shared
        .pending_ops
        .read()
        .map(|guard| {
            guard
                .values()
                .filter(|op| {
                    q.region
                        .as_deref()
                        .is_none_or(|r| op.region.as_deref() == Some(r))
                })
                .map(|op| {
                    json!({
                        "opId": op.op_id,
                        "region": op.region,
                        "name": op.name,
                        "ageMs": now.saturating_sub(op.started_at_ms),
                        "detail": op.detail,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let (recent_errors, recent_events): (Vec<StoredUiEvent>, Vec<StoredUiEvent>) = shared
        .events
        .read()
        .map(|guard| {
            let matching: Vec<StoredUiEvent> = guard
                .iter()
                .filter(|ev| {
                    q.region
                        .as_deref()
                        .is_none_or(|r| ev.region.as_deref() == Some(r))
                })
                .cloned()
                .collect();
            let errs = matching
                .iter()
                .rev()
                .filter(|ev| ev.level == "error" || ev.level == "warn")
                .take(20)
                .cloned()
                .collect();
            let tail = matching.into_iter().rev().take(30).collect();
            (errs, tail)
        })
        .unwrap_or_default();

    Json(json!({
        "ok": true,
        "webviewConnected": webview_connected,
        "heartbeatAgeMs": (hb > 0).then(|| now.saturating_sub(hb)),
        "stale": hb == 0 || now.saturating_sub(hb) > 8_000,
        "context": context,
        "pendingOperations": pending,
        "recentErrors": recent_errors,
        "recentEvents": recent_events,
    }))
    .into_response()
}

async fn dispatch_webview(shared: &Shared, method: &str, payload: Value) -> Response {
    let channel = match shared.channel.lock().ok().and_then(|g| g.clone()) {
        Some(ch) => ch,
        None => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(
                    json!({ "ok": false, "error": "WebView DevTools bridge is not attached yet." }),
                ),
            )
                .into_response();
        }
    };
    let id = shared.next_rpc.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    if let Ok(mut replies) = shared.replies.lock() {
        replies.insert(id, tx);
    }
    let command = DevtoolsCommand {
        id,
        method: method.to_owned(),
        payload,
    };
    if let Err(err) = channel.send(command) {
        if let Ok(mut replies) = shared.replies.lock() {
            replies.remove(&id);
        }
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": format!("Failed sending command to WebView: {err}") })),
        )
            .into_response();
    }
    match tokio::time::timeout(std::time::Duration::from_secs(RPC_TIMEOUT_SECS), rx).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(_)) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": "WebView dropped the DevTools reply." })),
        )
            .into_response(),
        Err(_) => {
            if let Ok(mut replies) = shared.replies.lock() {
                replies.remove(&id);
            }
            (
                StatusCode::GATEWAY_TIMEOUT,
                Json(json!({ "ok": false, "error": "Timed out waiting for WebView response." })),
            )
                .into_response()
        }
    }
}

async fn http_ui_snapshot(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    payload: Option<Json<Value>>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    dispatch_webview(
        &shared,
        "snapshot",
        payload.map(|p| p.0).unwrap_or(json!({})),
    )
    .await
}

async fn http_ui_query(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    dispatch_webview(&shared, "query", payload).await
}

async fn http_ui_act(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    dispatch_webview(&shared, "act", payload).await
}

async fn http_ui_navigate(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    dispatch_webview(&shared, "navigate", payload).await
}

#[derive(Deserialize)]
struct CaptureQuery {
    format: Option<String>,
}

async fn http_ui_capture(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Query(q): Query<CaptureQuery>,
) -> Response {
    if let Some(resp) = unauthorized_response(&shared, &headers) {
        return resp;
    }
    let Some(window) = shared.app.get_webview_window("main") else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "Main window is not open." })),
        )
            .into_response();
    };
    match capture_window_png(window).await {
        Ok(png) => {
            if q.format.as_deref() == Some("json") {
                Json(json!({
                    "ok": true,
                    "mimeType": "image/png",
                    "bytes": png.len(),
                    "dataBase64": BASE64.encode(&png),
                }))
                .into_response()
            } else {
                ([(header::CONTENT_TYPE, "image/png")], png).into_response()
            }
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": error })),
        )
            .into_response(),
    }
}

#[tauri::command]
pub fn devtools_attach(
    state: tauri::State<'_, Devtools>,
    channel: Channel<DevtoolsCommand>,
) -> DevtoolsStatus {
    if let Ok(mut guard) = state.0.channel.lock() {
        *guard = Some(channel);
    }
    state.0.last_heartbeat_ms.store(now_ms(), Ordering::Relaxed);
    status_of(&state.0)
}

#[tauri::command]
pub fn devtools_reply(state: tauri::State<'_, Devtools>, id: u64, result: Value) {
    if let Ok(mut replies) = state.0.replies.lock()
        && let Some(tx) = replies.remove(&id)
    {
        let _ = tx.send(result);
    }
}

#[tauri::command]
pub fn devtools_push(
    state: tauri::State<'_, Devtools>,
    events: Vec<UiEventInput>,
    context: Option<UiContextSummary>,
) {
    let now = now_ms();
    state.0.last_heartbeat_ms.store(now, Ordering::Relaxed);
    if let Some(ctx) = context
        && let Ok(mut guard) = state.0.context.write()
    {
        *guard = ctx;
    }
    for input in events {
        record_ui_event(&state.0, input, now);
    }
}

#[tauri::command]
pub fn devtools_status(state: tauri::State<'_, Devtools>) -> DevtoolsStatus {
    status_of(&state.0)
}

#[tauri::command]
pub fn devtools_set_enabled(state: tauri::State<'_, Devtools>, enabled: bool) -> DevtoolsStatus {
    state.0.enabled.store(enabled, Ordering::Relaxed);
    if enabled && state.0.url.read().ok().and_then(|g| g.clone()).is_none() {
        spawn_server(state.0.clone());
    }
    status_of(&state.0)
}

fn record_ui_event(shared: &Shared, input: UiEventInput, now: u64) {
    if input.level.as_deref() == Some("error") {
        tokamaq_telemetry::report_error(&tokamaq_telemetry::ErrorReport {
            source: &input.kind,
            kind: input.name.as_deref().unwrap_or("error"),
            message: input.message.as_deref().unwrap_or_default(),
            stack: input.stack.as_deref(),
            plugin: input.plugin.as_deref(),
            function: None,
        });
    }
    if let Some(op_id) = input.op_id.as_ref()
        && let Ok(mut pending) = shared.pending_ops.write()
    {
        if input.kind == "op.start" {
            pending.insert(
                op_id.clone(),
                PendingOp {
                    op_id: op_id.clone(),
                    started_at_ms: now,
                    region: input.region.clone(),
                    name: input.name.clone().unwrap_or_else(|| "operation".into()),
                    detail: input.detail.clone(),
                },
            );
        } else if input.kind == "op.end" || input.kind == "op.error" || input.kind == "op.abort" {
            pending.remove(op_id);
        }
    }
    let seq = shared.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let stored = StoredUiEvent {
        seq,
        timestamp_ms: now,
        source: "ui",
        kind: input.kind,
        level: input.level.unwrap_or_else(|| "info".into()),
        region: input.region,
        op_id: input.op_id,
        name: input.name,
        message: input.message,
        status: input.status,
        duration_ms: input.duration_ms,
        detail: input.detail,
        stack: input.stack,
        plugin: input.plugin,
    };
    if let Ok(mut guard) = shared.events.write() {
        while guard.len() >= MAX_UI_EVENTS {
            guard.pop_front();
            shared.dropped.fetch_add(1, Ordering::Relaxed);
        }
        guard.push_back(stored);
    }
}

fn status_of(shared: &Shared) -> DevtoolsStatus {
    DevtoolsStatus {
        enabled: shared.enabled.load(Ordering::Relaxed),
        url: shared.url.read().ok().and_then(|g| g.clone()),
        discovery_path: shared
            .discovery_path
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|p| p.display().to_string())),
        webview_connected: shared.channel.lock().map(|g| g.is_some()).unwrap_or(false),
    }
}

fn discovery_dir() -> Option<PathBuf> {
    let app_name = if cfg!(debug_assertions) {
        "Tokamaq.dev"
    } else {
        "Tokamaq"
    };
    std::env::var_os("TOKAMAQ_SERVER_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            directories::ProjectDirs::from("com", "pixelscortex", app_name)
                .map(|p| p.data_local_dir().to_owned())
        })
}

fn write_discovery(url: &str, token: &str) -> Option<PathBuf> {
    let path = discovery_dir()?.join("devtools.json");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({
        "pid": std::process::id(),
        "url": url,
        "token": token,
        "version": env!("CARGO_PKG_VERSION"),
        "startedAt": now_ms(),
    });
    let body = serde_json::to_vec_pretty(&payload).ok()?;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write as _;
    let mut file = opts.open(&path).ok()?;
    file.write_all(&body).ok()?;
    Some(path)
}

fn random_hex_32() -> String {
    let mut bytes = [0u8; 32];
    let _ = getrandom::fill(&mut bytes);
    hex::encode(bytes)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
