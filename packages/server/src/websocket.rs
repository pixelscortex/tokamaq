//! Thin WebSocket adapter. All execution and outbound ordering remain
//! in the same Tower session used by desktop; network failures drop that owner.

use crate::{
    Server,
    identity::{AuthContext, DeviceSocket, Identities, RevokeError, Role, User},
    protocol::Request,
    storage::http as storage_http,
};
use axum::{
    Extension, Router,
    extract::{
        MatchedPath, Path, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::{
    future::Future,
    io,
    net::SocketAddr,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
};

use subtle::ConstantTimeEq as _;
use tokio_util::{
    sync::{CancellationToken, WaitForCancellationFutureOwned},
    task::TaskTracker,
};

pub use crate::web::HostedWeb;

mod database;
mod diagnostics;
mod machine;
mod members;
mod plugin_releases;
mod response;
mod sign_in;
mod sign_in_limit;

use response::{account_result, snapshots};

const CONNECTIONS: u32 = 64;
const MESSAGE_BYTES: usize = engine::MAX_WIRE_MESSAGE_BYTES;
pub const DEVICE_SIGNED_OUT: u16 = 4001;
const PLUGIN_MACHINE_STREAM_PATH: &str = "/devices/machines/live";
const DEVICE_STREAM_PATH: &str = "/devices/live";
pub const WS_PROTOCOL: &str = "tokamaq";
const RUNNER_WORKER_PATH: &str = "/local-worker";
const WS_BEARER_PREFIX: &str = "tokamaq.bearer.";
const DEVICE_REVOKE_PATH: &str = "/devices/{id}/revoke";
const LAST_SEEN_FLUSH_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone)]
struct Adapter {
    server: Arc<Server>,
    stopping: CancellationToken,
    storage_uploads: TaskTracker,
    connections: Arc<Semaphore>,
    snapshot_streams: Arc<Semaphore>,
    access: Option<LocalAccess>,
    origins: Arc<Vec<String>>,
    hosted: bool,
    runner_control: Option<Arc<str>>,
    plugin_edits: Arc<tokio::sync::Mutex<()>>,
    identities: Arc<Identities>,
    cloud_auth: Option<Arc<crate::auth_provider::CloudJwtVerifier>>,
    profile_updates: Arc<tokio::sync::Mutex<()>>,
    // Keep management permission checks and writes ordered while a provider runs.
    member_edits: Arc<tokio::sync::Mutex<()>>,
    // A reset must not finish between verifying an old password and issuing a device key.
    credentials: Arc<tokio::sync::RwLock<()>>,
    owner_setup: Arc<tokio::sync::Mutex<Option<sign_in::SetupLease>>>,
    sign_in_limit: Arc<std::sync::Mutex<sign_in_limit::SignInLimit>>,
    trusted_sign_in_proxies: Vec<std::net::IpAddr>,
}

impl Adapter {
    async fn update_user(
        &self,
        save: impl FnOnce() -> Result<User, String>,
    ) -> Result<User, String> {
        let _update = self.profile_updates.lock().await;
        self.server.update_user(save).await
    }
}

fn allowed_origins(web: Option<&HostedWeb>) -> Arc<Vec<String>> {
    Arc::new({
        let mut origins: Vec<String> = std::env::var("TOKAMAQ_ALLOWED_ORIGINS")
            .map(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_else(|_| {
                vec![
                    "tauri://localhost".into(),
                    "http://tauri.localhost".into(),
                    "http://127.0.0.1:1420".into(),
                ]
            });
        if let Some(web) = web {
            origins.push(web.origin.clone());
        }
        origins
    })
}

/// Bootstrap capability and local discovery metadata. Never log the token.
#[derive(Clone)]
pub struct LocalAccess {
    pub token: String,
    pub identity: serde_json::Value,
}

/// Own and await this future until completion, then close the backend. Shutdown
/// closes idle upgraded sockets too, and waits for their session owners to drop.
/// Without hosted configuration, non-loopback listeners are refused.
pub async fn serve(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    serve_with_access(listener, server, shutdown, None).await
}

pub async fn serve_with_access(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    access: Option<LocalAccess>,
) -> std::io::Result<()> {
    serve_with_web(listener, server, shutdown, access, None).await
}

pub async fn serve_with_web(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    access: Option<LocalAccess>,
    web: Option<HostedWeb>,
) -> std::io::Result<()> {
    let identities = if web.is_some() {
        Identities::bootstrap(
            access
                .as_ref()
                .map(|a| a.token.as_str())
                .unwrap_or_default(),
        )
    } else {
        Identities::local(access.as_ref().map(|a| a.token.as_str()))
    };
    serve_with_identities(
        listener,
        server,
        shutdown,
        access,
        web,
        Arc::new(identities),
    )
    .await
}

pub async fn serve_with_identities(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    access: Option<LocalAccess>,
    web: Option<HostedWeb>,
    identities: Arc<Identities>,
) -> std::io::Result<()> {
    serve_inner(listener, server, shutdown, access, web, identities, None).await
}

#[cfg(feature = "local-runtime")]
/// Adds the Runner's plugin process socket to the authenticated loopback listener.
pub async fn serve_runner(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    access: LocalAccess,
    control: String,
    worker: axum::routing::MethodRouter,
    desktop: bool,
) -> io::Result<()> {
    let identities = Arc::new(Identities::local(Some(&access.token)));
    serve_inner(
        listener,
        server,
        shutdown,
        Some(access),
        None,
        identities,
        Some((control, worker, desktop)),
    )
    .await
}

async fn serve_inner(
    listener: TcpListener,
    server: Arc<Server>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    access: Option<LocalAccess>,
    web: Option<HostedWeb>,
    identities: Arc<Identities>,
    runner: Option<(String, axum::routing::MethodRouter, bool)>,
) -> io::Result<()> {
    let (runner_control, worker, desktop) = runner
        .map_or((None, None, false), |(control, worker, desktop)| {
            (Some(Arc::from(control)), Some(worker), desktop)
        });
    let listen = check_listener_address(&listener, access.as_ref(), web.is_some())?;
    // Revocation is persisted before cleanup. Retry it before serving clients
    // in case the previous process stopped between those steps.
    server
        .clear_revoked_window_state(&identities)
        .await
        .map_err(io::Error::other)?;
    let public_origin = match &web {
        Some(web) => web.public_origin.clone(),
        None => crate::web::configured_public_url()?
            .or_else(|| cfg!(feature = "local-runtime").then(|| format!("http://{listen}"))),
    };
    server
        .machines()
        .configure(identities.clone(), public_origin.clone(), desktop)?;
    let stopping = CancellationToken::new();
    let connections = Arc::new(Semaphore::new(CONNECTIONS as usize));
    let hosted = web.is_some();
    let cloud_auth = crate::auth_provider::CloudJwtVerifier::from_env()?.map(Arc::new);
    let storage_uploads = TaskTracker::new();
    let adapter = Adapter {
        server,
        hosted,
        runner_control,
        plugin_edits: Arc::default(),
        identities: identities.clone(),
        cloud_auth,
        profile_updates: Arc::default(),
        member_edits: Arc::default(),
        credentials: Arc::default(),
        owner_setup: Arc::default(),
        sign_in_limit: Arc::default(),
        trusted_sign_in_proxies: trusted_sign_in_proxies()?,
        stopping: stopping.clone(),
        storage_uploads: storage_uploads.clone(),
        connections: connections.clone(),
        snapshot_streams: Arc::new(Semaphore::new(CONNECTIONS as usize)),
        access,
        origins: allowed_origins(web.as_ref()),
    };
    let http_actions = crate::http_actions::router(
        adapter.server.clone(),
        stopping.clone(),
        web,
        public_origin,
        listen,
    )?;
    // Catch-all plugin paths belong in a fallback router so Axum can keep
    // the core asset and reload paths registered independently.
    let app = wrap_workspace_prefix(routes(adapter, worker).fallback_service(http_actions));
    // The listener owns and awaits HTTP connection tasks, but graceful HTTP shutdown
    // alone can wait forever on an incomplete upgrade header. Give EVERY
    // accepted socket cancellable I/O before handing it to Hyper, not just the
    // connections that eventually reach our WebSocket handler.
    let listener = ShutdownListener {
        listener,
        stopping: stopping.clone(),
    };
    let presence = hosted.then(|| start_last_seen_timer(identities.clone(), stopping.clone()));
    let serving = crate::http_listener::serve(listener, app, stopping.clone());
    tokio::pin!(serving);
    let result = tokio::select! {
        result = &mut serving => result,
        () = shutdown => {
            stopping.cancel();
            serving.await
        }
    };
    stopping.cancel();
    storage_uploads.close();
    storage_uploads.wait().await;
    // Axum does not wait for upgraded connections. Permits include the upgrade
    // handshake, so none can escape this barrier and outlive storage shutdown.
    let _all = connections.acquire_many(CONNECTIONS).await;
    if let Some(presence) = presence {
        if let Err(error) = presence.await {
            eprintln!("Device last-seen timer failed: {error}");
        }
        flush_last_seen(identities).await;
    }
    result
}

fn check_listener_address(
    listener: &TcpListener,
    access: Option<&LocalAccess>,
    hosted: bool,
) -> io::Result<SocketAddr> {
    if hosted && access.is_none_or(|access| access.token.chars().count() < 32) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Hosted mode requires an access token of at least 32 characters",
        ));
    }
    let listen = listener.local_addr()?;
    if !listen.ip().is_loopback() && (!hosted || access.is_none()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unauthenticated POC must bind loopback",
        ));
    }
    Ok(listen)
}

fn trusted_sign_in_proxies() -> io::Result<Vec<std::net::IpAddr>> {
    std::env::var("TOKAMAQ_TRUSTED_PROXY")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            value
                .parse::<std::net::IpAddr>()
                .map(|ip| ip.to_canonical())
        })
        .collect::<Result<_, _>>()
        .map_err(io::Error::other)
}

fn routes(adapter: Adapter, worker: Option<axum::routing::MethodRouter>) -> Router {
    let mut app = Router::new()
        .route("/account", get(whoami).post(rename))
        .route("/ws", get(upgrade))
        .route(crate::machine_wire::PATH, get(machine::upgrade))
        .route("/plugins", get(plugins))
        .route(
            storage_http::UPLOAD,
            post(upload_file).patch(upload_file).head(upload_status),
        )
        .route(storage_http::FILE, get(download_file).head(download_file))
        .route("/plugins/{id}/{revision}/assets/{*name}", get(plugin_asset))
        .route("/plugins/{id}/runner/{file}", get(plugin_runner_asset))
        .merge(database::routes())
        .merge(diagnostics::routes());
    if adapter.hosted {
        app = app
            .route("/health", get(|| async { "ok" }))
            .merge(members::routes())
            .merge(sign_in::routes())
            .route(DEVICE_STREAM_PATH, get(devices_live))
            .route(PLUGIN_MACHINE_STREAM_PATH, get(plugin_machines_live))
            .route(DEVICE_REVOKE_PATH, post(revoke_device));
    } else if adapter.access.is_some() {
        app = app.route("/health", get(health));
    }
    if adapter.access.is_some() {
        app = app
            .route("/shutdown", post(stop))
            .route("/plugins/{id}/reload", post(reload_plugin));
    }
    if adapter.access.is_some() || adapter.runner_control.is_some() {
        app = app.merge(plugin_releases::routes()).route(
            storage_http::CONTROL,
            get(list_uploads).post(remove_uploads),
        );
    }
    if !adapter.hosted && adapter.runner_control.is_some() {
        app = app.merge(plugin_releases::local_routes());
    }
    #[cfg(not(feature = "local-runtime"))]
    {
        app = app.route(RUNNER_WORKER_PATH, get(refuse_local_worker));
    }
    let mut app = app
        .layer(middleware::from_fn_with_state(adapter.clone(), authorize))
        .with_state(adapter.clone());
    if let Some(worker) = worker {
        // Its handlers use Runner state; authorization still uses workspace state.
        app = app.merge(
            Router::new()
                .route(RUNNER_WORKER_PATH, worker)
                .layer(middleware::from_fn_with_state(adapter, authorize)),
        );
    }
    app
}

#[cfg(not(feature = "local-runtime"))]
async fn refuse_local_worker(
    upgrade: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    const REASON: &str = "This server has no local runtime";
    match upgrade {
        Ok(upgrade) => upgrade
            .protocols([WS_PROTOCOL])
            .on_upgrade(|mut socket| async move {
                // A browser WebSocket cannot read an HTTP rejection body. Use the
                // Runner's startup refusal frame so a misdirected caller sees why.
                let refusal = serde_json::json!({"type": "closed", "reason": REASON});
                let _ = socket.send(Message::Text(refusal.to_string().into())).await;
                let _ = socket.send(Message::Close(None)).await;
            }),
        Err(_) => (StatusCode::NOT_IMPLEMENTED, REASON).into_response(),
    }
}

fn start_last_seen_timer(
    identities: Arc<Identities>,
    stopping: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Start one interval from now, rather than flushing on the first connection.
        let mut ticks = tokio::time::interval_at(
            tokio::time::Instant::now() + LAST_SEEN_FLUSH_INTERVAL,
            LAST_SEEN_FLUSH_INTERVAL,
        );
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = stopping.cancelled() => break,
                _ = ticks.tick() => flush_last_seen(identities.clone()).await,
            }
        }
    })
}

async fn flush_last_seen(identities: Arc<Identities>) {
    // A lost display timestamp must never prevent use of an otherwise valid key.
    match tokio::task::spawn_blocking(move || {
        identities.flush_plugin_machine_presence()?;
        identities.flush_last_seen()
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(error)) => eprintln!("Could not save device last seen: {error}"),
        Err(error) => eprintln!("Device last-seen task failed: {error}"),
    }
}

async fn authorize(
    State(adapter): State<Adapter>,
    headers: HeaderMap,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    use tokamaq_telemetry::{OpenTelemetrySpanExt as _, tracing, tracing::Instrument as _};

    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str)
        .unwrap_or("unmatched");
    let method = request.method().as_str().to_owned();
    let span = tracing::info_span!(
        "http.request",
        method = %method,
        route = %route,
        status = tracing::field::Empty,
    );
    if let Some(tp) = headers.get("traceparent").and_then(|v| v.to_str().ok()) {
        let parent = tokamaq_telemetry::extract_traceparent(tp);
        let _ = span.set_parent(parent);
    }
    let response = authorize_inner(adapter, headers, request, next)
        .instrument(span.clone())
        .await;
    span.record("status", response.status().as_u16());
    response
}

async fn authorize_inner(
    adapter: Adapter,
    headers: HeaderMap,
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    let path = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    let members_route = adapter.hosted && members::matches_path(path);
    let database_route = database::matches_path(path) || diagnostics::matches_path(path);
    let local_edit = plugin_releases::matches_local_path(path);
    let release_route = local_edit || plugin_releases::matches_path(path);
    let worker_route = path == Some(RUNNER_WORKER_PATH);
    let storage_route = matches!(path, Some(storage_http::UPLOAD | storage_http::FILE));
    let origin = headers.get("origin");
    if local_edit && let Some(error) = refuse_nonlocal_control(&request) {
        return error;
    }
    if let Some(origin) = origin
        && !allows_request_origin(&adapter, path, request.uri().path(), &headers, origin)
    {
        return auth_error(
            release_route,
            StatusCode::FORBIDDEN,
            "Origin is not allowed",
        );
    }
    if request.method() == Method::OPTIONS
        && let Some((methods, allowed_headers)) = preflight_route(path)
    {
        return with_origin(
            authorization_preflight(&headers, methods, allowed_headers),
            origin,
        );
    }
    if path == Some(crate::machine_wire::PATH) {
        return next.run(request).await;
    }
    let public = storage_route
        || (adapter.hosted
            && (request.uri().path() == "/health"
                || matches!(path, Some(sign_in::METHODS | sign_in::SIGN_IN))));
    if !public {
        let reject =
            |status, reason| with_origin(auth_error(release_route, status, reason), origin);
        let socket_bearer = (worker_route || path == Some("/ws"))
            .then(|| websocket_bearer(&headers))
            .flatten();
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "));
        // A control credential authorizes exactly these operations and never
        // establishes a workspace identity or authenticates a socket.
        let plugin_edit = release_route || path == Some("/plugins/{id}/reload");
        if (!plugin_edit || origin.is_none())
            && runner_control_authorized(
                request.method(),
                path,
                bearer,
                adapter.runner_control.as_deref(),
            )
        {
            return with_origin(next.run(request).await, origin);
        }
        let actual = bearer.or(socket_bearer.as_deref()).unwrap_or_default();
        let Some(auth) = authenticate_bearer(&adapter, actual).await else {
            // An allowed origin may read the 401, so a client can tell a rejected
            // token from a refused origin or an unreachable server.
            return reject(StatusCode::UNAUTHORIZED, "A valid bearer key is required");
        };
        if !role_allowed(
            auth.user.role,
            request.uri().path(),
            release_route || database_route,
            members_route,
        ) {
            return reject(StatusCode::FORBIDDEN, "The owner role is required");
        }
        request.extensions_mut().insert(auth);
    }
    with_origin(next.run(request).await, origin)
}

async fn authenticate_bearer(adapter: &Adapter, token: &str) -> Option<AuthContext> {
    if let Some(auth) = adapter.identities.authenticate(token) {
        return Some(auth);
    }
    let verifier = adapter.cloud_auth.as_ref()?;
    let verified = verifier.verify(token).await?;
    adapter.identities.ensure_external_session(&verified)
}

fn wrap_workspace_prefix(app: Router) -> Router {
    let workspace_id = std::env::var("TOKAMAQ_WORKSPACE_ID")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let Some(expected_workspace) = workspace_id else {
        return app;
    };
    let prefix = format!("/w/{expected_workspace}");
    Router::new().fallback(move |mut req: axum::extract::Request| {
        let app = app.clone();
        let prefix = prefix.clone();
        async move {
            if !rewrite_workspace_path(&mut req, &prefix) {
                return StatusCode::FORBIDDEN.into_response();
            }
            tower::ServiceExt::oneshot(app, req)
                .await
                .unwrap_or_else(|e| match e {})
        }
    })
}

fn rewrite_workspace_path(req: &mut axum::extract::Request, prefix: &str) -> bool {
    let path = req.uri().path().to_owned();
    if !path.starts_with("/w/") {
        return true;
    }
    let rest = if path == prefix {
        Some("/")
    } else {
        path.strip_prefix(prefix).filter(|r| r.starts_with('/'))
    };
    let Some(rest) = rest else {
        return false;
    };
    let pq = match req.uri().query() {
        Some(query) => format!("{rest}?{query}"),
        None => rest.to_owned(),
    };
    let mut parts = req.uri().clone().into_parts();
    if let Ok(path_and_query) = pq.parse() {
        parts.path_and_query = Some(path_and_query);
        if let Ok(uri) = axum::http::Uri::from_parts(parts) {
            *req.uri_mut() = uri;
        }
    }
    true
}

fn refuse_nonlocal_control(request: &axum::extract::Request) -> Option<Response> {
    let origin = request.headers().contains_key("origin");
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<PeerAddr>>();
    (!local_control_peer(origin, peer.map(|peer| peer.0.0))).then(|| {
        auth_error(
            true,
            StatusCode::FORBIDDEN,
            "This route requires a local Runner caller",
        )
    })
}

fn local_control_peer(has_origin: bool, peer: Option<SocketAddr>) -> bool {
    !has_origin && peer.is_some_and(|peer| peer.ip().to_canonical().is_loopback())
}

#[cfg(test)]
#[test]
fn local_plugin_control_requires_a_loopback_peer_without_origin() {
    let local = "127.0.0.1:123".parse().unwrap();
    let remote = "203.0.113.1:123".parse().unwrap();
    assert!(local_control_peer(false, Some(local)));
    assert!(!local_control_peer(true, Some(local)));
    assert!(!local_control_peer(false, Some(remote)));
    assert!(!local_control_peer(false, None));
}

fn role_allowed(role: Role, path: &str, release_route: bool, members_route: bool) -> bool {
    let owner_only = release_route
        || path == "/shutdown"
        || path == storage_http::CONTROL
        || path.ends_with("/reload");
    (!owner_only || role == Role::Owner) && (!members_route || members::can_manage(role))
}

fn auth_error(release_route: bool, status: StatusCode, reason: &str) -> Response {
    if release_route {
        plugin_releases::error_response(status, reason)
    } else {
        status.into_response()
    }
}

fn allows_request_origin(
    adapter: &Adapter,
    matched: Option<&str>,
    path: &str,
    headers: &HeaderMap,
    origin: &axum::http::HeaderValue,
) -> bool {
    let browser_route = matches!(
        matched,
        Some(
            storage_http::UPLOAD | storage_http::FILE | RUNNER_WORKER_PATH | "/plugins/{id}/reload"
        )
    ) || plugin_releases::matches_path(matched)
        || database::matches_path(matched)
        || diagnostics::matches_path(matched)
        || (adapter.hosted && members::matches_path(matched))
        || matches!(path, "/account" | "/ws" | "/plugins")
        || path.starts_with("/devices/")
        || (adapter.hosted && path.starts_with("/auth/"))
        || (path.starts_with("/plugins/") && path.contains("/assets/"));
    browser_route
        && (adapter
            .origins
            .iter()
            .any(|allowed| origin.as_bytes() == allowed.as_bytes())
            || (adapter.hosted && same_http_origin(headers, origin)))
}

fn runner_control_authorized(
    method: &Method,
    path: Option<&str>,
    bearer: Option<&str>,
    control: Option<&str>,
) -> bool {
    let allowed = match *method {
        Method::GET => matches!(
            path,
            Some("/plugins" | plugin_releases::AVAILABLE | storage_http::CONTROL)
        ),
        Method::POST => matches!(
            path,
            Some(
                "/plugins/{id}/reload"
                    | plugin_releases::LOCAL
                    | plugin_releases::PROBLEMS
                    | plugin_releases::INSTALL
                    | plugin_releases::REMOVE
                    | storage_http::CONTROL
            )
        ),
        _ => false,
    };
    allowed
        && bearer.zip(control).is_some_and(|(actual, expected)| {
            bool::from(actual.as_bytes().ct_eq(expected.as_bytes()))
        })
}

fn preflight_route(path: Option<&str>) -> Option<(&'static str, &'static str)> {
    match path {
        Some(storage_http::UPLOAD) => Some((
            "POST, PATCH, HEAD",
            "upload-offset, upload-length, content-type, x-file-name",
        )),
        Some(storage_http::FILE) => Some(("GET, HEAD", "range")),
        Some("/account") => Some(("GET, POST", "authorization")),
        Some(members::MEMBERS) => Some(("GET, POST", "authorization, content-type")),
        Some(members::LIVE) => Some(("GET", "authorization")),
        Some(members::ROLE | members::REVOKE | members::RESET) => {
            Some(("POST", "authorization, content-type"))
        }
        Some(sign_in::SIGN_IN | sign_in::OWNER_KEY | sign_in::OWNER_SETUP) => {
            Some(("POST", "authorization, content-type"))
        }
        Some(
            sign_in::METHODS
            | DEVICE_STREAM_PATH
            | PLUGIN_MACHINE_STREAM_PATH
            | "/plugins"
            | plugin_releases::AVAILABLE
            | "/plugins/{id}/{revision}/assets/{*name}",
        ) => Some(("GET", "authorization")),
        path if database::matches_path(path) || diagnostics::matches_path(path) => {
            Some(("GET", "authorization, traceparent"))
        }
        Some(plugin_releases::INSTALL | plugin_releases::REMOVE | "/plugins/{id}/reload") => {
            Some(("POST", "authorization, content-type"))
        }
        Some(DEVICE_REVOKE_PATH) => Some(("POST", "authorization")),
        _ => None,
    }
}

// Only called once the origin has passed the allowlist above.
fn with_origin(mut response: Response, origin: Option<&axum::http::HeaderValue>) -> Response {
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert("access-control-allow-origin", origin.clone());
        response
            .headers_mut()
            .insert("vary", "Origin".parse().expect("header"));
    }
    response
}

// Direct HTTP hosting needs no origin configuration, even on a wildcard bind.
// TLS proxies use TOKAMAQ_PUBLIC_URL; never trust forwarded headers for this.
fn same_http_origin(headers: &HeaderMap, origin: &axum::http::HeaderValue) -> bool {
    headers
        .get("host")
        .and_then(|host| host.to_str().ok())
        .and_then(|host| reqwest::Url::parse(&format!("http://{host}")).ok())
        .is_some_and(|url| origin.as_bytes() == url.origin().ascii_serialization().as_bytes())
}

async fn upload_file(
    State(adapter): State<Adapter>,
    Path(token): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    expose_upload_headers(
        storage_http::write(
            adapter.server,
            &adapter.storage_uploads,
            token,
            method,
            headers,
            body,
        )
        .await,
    )
}

async fn upload_status(State(adapter): State<Adapter>, Path(token): Path<String>) -> Response {
    expose_upload_headers(storage_http::head(&adapter.server, token).await)
}

fn expose_upload_headers(mut response: Response) -> Response {
    response.headers_mut().insert(
        "access-control-expose-headers",
        axum::http::HeaderValue::from_static("Upload-Offset, Upload-Length"),
    );
    response
}

async fn list_uploads(State(adapter): State<Adapter>) -> Response {
    match adapter.server.storage_uploads().await {
        Ok(uploads) => match serde_json::to_string(&uploads) {
            Ok(body) => storage_control_response(body),
            Err(error) => storage_http::storage_error(error.into()),
        },
        Err(error) => storage_http::storage_error(error),
    }
}

async fn remove_uploads(State(adapter): State<Adapter>) -> Response {
    match adapter.server.remove_storage_uploads().await {
        Ok(removed) => {
            storage_control_response(serde_json::json!({ "removed": removed }).to_string())
        }
        Err(error) => storage_http::storage_error(error),
    }
}

fn storage_control_response(body: String) -> Response {
    ([("content-type", "application/json")], body).into_response()
}

async fn download_file(
    State(adapter): State<Adapter>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    storage_http::get(&adapter.server, &id, method, headers).await
}

async fn health(State(adapter): State<Adapter>) -> Response {
    (
        [("content-type", "application/json")],
        adapter.access.expect("local route").identity.to_string(),
    )
        .into_response()
}

async fn stop(State(adapter): State<Adapter>) -> StatusCode {
    adapter.stopping.cancel();
    StatusCode::ACCEPTED
}

async fn whoami(Extension(caller): Extension<AuthContext>) -> Response {
    account_result(Ok(serde_json::json!(caller.user)))
}

#[derive(serde::Deserialize)]
struct DisplayName {
    name: String,
}

async fn rename(
    State(adapter): State<Adapter>,
    Extension(caller): Extension<AuthContext>,
    body: String,
) -> Response {
    let result = async {
        let input: DisplayName = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        let user = adapter
            .update_user(|| adapter.identities.rename(&caller.user.id, &input.name))
            .await?;
        Ok(serde_json::json!(user))
    }
    .await;
    account_result(result)
}

async fn devices_live(
    State(adapter): State<Adapter>,
    Extension(caller): Extension<AuthContext>,
) -> Response {
    snapshots(adapter, caller, |adapter, caller| {
        adapter.identities.devices(caller)
    })
}

async fn plugin_machines_live(
    State(adapter): State<Adapter>,
    Extension(caller): Extension<AuthContext>,
) -> Response {
    if !members::can_manage(caller.user.role) {
        return StatusCode::FORBIDDEN.into_response();
    }
    snapshots(adapter, caller, |adapter, caller| {
        let (caller, _) = adapter.identities.active_caller(caller)?;
        members::can_manage(caller.user.role)
            .then(|| adapter.server.machines().snapshots(&adapter.identities))
    })
}

fn authorization_preflight(
    headers: &HeaderMap,
    methods: &'static str,
    allowed_headers: &'static str,
) -> Response {
    let requested_method = headers
        .get("access-control-request-method")
        .and_then(|method| method.to_str().ok());
    if !headers.contains_key("origin")
        || !requested_method
            .is_some_and(|requested| methods.split(", ").any(|method| method == requested))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    (
        StatusCode::NO_CONTENT,
        [
            ("access-control-allow-methods", methods),
            ("access-control-allow-headers", allowed_headers),
        ],
    )
        .into_response()
}

fn websocket_bearer(headers: &HeaderMap) -> Option<std::borrow::Cow<'_, str>> {
    // Browser WebSockets cannot set Authorization. Read the credential from
    // the offered protocols, and negotiate only the public "tokamaq" protocol.
    let protocol = headers
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .find_map(|value| value.trim().strip_prefix(WS_BEARER_PREFIX))?;
    percent_encoding::percent_decode_str(protocol)
        .decode_utf8()
        .ok()
}

async fn revoke_device(
    State(adapter): State<Adapter>,
    Extension(caller): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Response {
    match adapter.identities.revoke_device(&caller, &id) {
        Ok(()) => account_result(Ok(serde_json::json!({"revoked": id}))),
        Err(RevokeError::Unknown) => StatusCode::NOT_FOUND.into_response(),
        Err(RevokeError::Forbidden) => StatusCode::FORBIDDEN.into_response(),
        Err(RevokeError::Store(error)) => {
            eprintln!("Could not save device sign-out: {error}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn plugin_result(result: Result<serde_json::Value, crate::Error>) -> Response {
    match result {
        Ok(value) => ([("content-type", "application/json")], value.to_string()).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            [("content-type", "application/json")],
            serde_json::json!({"error":error.to_string()}).to_string(),
        )
            .into_response(),
    }
}
async fn plugins(State(adapter): State<Adapter>) -> Response {
    plugin_result(adapter.server.plugins().await)
}
async fn reload_plugin(State(adapter): State<Adapter>, Path(id): Path<String>) -> Response {
    let guard = match plugin_releases::edit_guard(&adapter) {
        Ok(guard) => guard,
        Err(error) => return plugin_releases::error_response(error.status, &error.reason),
    };
    plugin_result(
        adapter
            .server
            .reload_plugin_with_lease(id, Some(guard))
            .await,
    )
}
async fn plugin_asset(
    State(adapter): State<Adapter>,
    Path((id, revision, name)): Path<(String, String, String)>,
) -> Response {
    match adapter
        .server
        .plugin_asset_at(id, name.clone(), Some(revision))
        .await
    {
        Ok(Some(bytes)) => {
            let content_type = if name.ends_with(".js") {
                "text/javascript"
            } else if name.ends_with(".css") {
                "text/css"
            } else if name.ends_with(".html") {
                "text/html"
            } else {
                "application/json"
            };
            let stream =
                futures_util::stream::try_unfold((bytes, 0u64), |(asset, offset)| async move {
                    if offset == asset.len {
                        return Ok::<_, std::io::Error>(None);
                    }
                    let chunk = asset
                        .read(offset, 64 * 1024)
                        .map_err(std::io::Error::other)?;
                    let next = offset + chunk.len() as u64;
                    Ok(Some((chunk, (asset, next))))
                });
            (
                [
                    ("content-type", content_type),
                    ("cache-control", "private, max-age=31536000, immutable"),
                ],
                axum::body::Body::from_stream(stream),
            )
                .into_response()
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => plugin_result(Err(error)),
    }
}

async fn plugin_runner_asset(
    State(adapter): State<Adapter>,
    Path((id, file)): Path<(String, String)>,
) -> Response {
    match adapter.server.plugin_runner_asset(id, file.clone()).await {
        Ok(Some(bytes)) => {
            let content_type = if file.ends_with(".js") {
                "text/javascript"
            } else {
                "application/json"
            };
            (
                [
                    ("content-type", content_type),
                    ("cache-control", "private, no-store"),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => plugin_result(Err(error)),
    }
}

async fn upgrade(
    State(adapter): State<Adapter>,
    Extension(auth): Extension<AuthContext>,
    ws: WebSocketUpgrade,
) -> Response {
    let Ok(permit) = adapter.connections.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if adapter.stopping.is_cancelled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    ws.protocols([WS_PROTOCOL])
        .max_message_size(MESSAGE_BYTES)
        .max_frame_size(MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            connection(socket, adapter, auth).await;
        })
        .into_response()
}

async fn connection(mut socket: WebSocket, adapter: Adapter, caller: AuthContext) {
    let (session, revoked) = {
        // The HTTP upgrade may have identified an older name or role. Admit
        // with the latest profile, ordered against changes to existing sessions.
        let _profiles = adapter.profile_updates.lock().await;
        let Some((auth, revoked)) = adapter.identities.active_caller(&caller) else {
            return;
        };
        let session = tokio::select! {
            _ = adapter.stopping.cancelled() => return,
            _ = revoked.cancelled() => return,
            session = adapter.server.connect_authenticated(auth, revoked.clone(), !adapter.hosted && adapter.access.is_some()) => match session { Ok(session) => session, Err(_) => return },
        };
        (session, revoked)
    };
    adapter
        .identities
        .record_last_seen(&caller, DeviceSocket::Opened);
    tokio::select! {
        biased;
        _ = revoked.cancelled() => {
            let close = Message::Close(Some(CloseFrame { code: DEVICE_SIGNED_OUT, reason: "Device signed out".into() }));
            let _ = tokio::time::timeout(Duration::from_millis(250), socket.send(close)).await;
        },
        _ = connection_session(&mut socket, session, adapter.stopping) => {},
    }
    adapter
        .identities
        .record_last_seen(&caller, DeviceSocket::Closed);
}

async fn connection_session(
    socket: &mut WebSocket,
    mut session: crate::Session,
    stopping: CancellationToken,
) {
    let mut service = session.sender();
    // Why the server ended the session, for its log. A window only learns that
    // the socket closed, so without this an ended session leaves no trace.
    let ended = loop {
        tokio::select! {
            _ = stopping.cancelled() => break None,
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let request = match serde_json::from_str::<Request>(&text) {
                            Ok(request) => request,
                            Err(error) => break Some(format!(
                                "unreadable request ({} bytes): {:?} at column {}",
                                text.len(), error.classify(), error.column(),
                            )),
                        };
                        // Admission failures terminate the stream rather than
                        // race a transport-generated error ahead of prior updates.
                        if tower::Service::call(&mut service, request).await.is_err() {
                            break Some("request not admitted".into());
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                    Some(Ok(Message::Close(_))) | None => break None,
                    Some(Ok(_)) => break Some("unsupported message type".into()),
                    // ShutdownIo returns EOF on cancellation. It can win the
                    // select race against stopping.cancelled() before a close
                    // handshake, which is an expected server shutdown.
                    Some(Err(_)) if stopping.is_cancelled() => break None,
                    Some(Err(error)) => break Some(format!("socket error: {error}")),
                }
            }
            event = session.recv() => {
                let event = match event {
                    Ok(Some(event)) => event,
                    Ok(None) => break Some("session ended by the server".into()),
                    Err(_) => break Some("session fell behind and was dropped".into()),
                };
                let Ok(text) = serde_json::to_string(&event) else {
                    break Some("event could not be written".into());
                };
                // A peer that stops reading must not keep its subscription alive
                // forever after the bounded coordinator queue has disconnected it.
                let sent = tokio::time::timeout(Duration::from_secs(5), socket.send(Message::Text(text.into()))).await;
                if !matches!(sent, Ok(Ok(()))) { break Some("peer stopped reading".into()); }
            }
        }
    };
    if let Some(reason) = ended {
        eprintln!("Connection ended by the server: {reason}");
    }
    // Dropping session immediately retires subscriptions, even if its command
    // queue is full. Do not await a peer close handshake before doing so.
    drop(session);
}

/// Socket cancellation is deliberately below HTTP parsing. Returning EOF/error
/// wakes Hyper's owned tasks so Axum can join them; we never detach a partial
/// request by dropping the outer serve future or racing a handler timeout.
pub(crate) struct ShutdownListener {
    pub(crate) listener: TcpListener,
    pub(crate) stopping: CancellationToken,
}

impl axum::serve::Listener for ShutdownListener {
    type Io = ShutdownIo;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        // Reuse Axum's maintained accept-error retry/backoff policy.
        let (stream, address) = axum::serve::Listener::accept(&mut self.listener).await;
        let stopping = Box::pin(self.stopping.clone().cancelled_owned());
        (ShutdownIo { stream, stopping }, address)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

#[derive(Clone)]
pub(crate) struct PeerAddr(pub(crate) SocketAddr);

pub(crate) struct ShutdownIo {
    stream: TcpStream,
    stopping: Pin<Box<WaitForCancellationFutureOwned>>,
}

impl AsyncRead for ShutdownIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.stopping.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Ok(())); // EOF, including a peer stuck mid-header.
        }
        Pin::new(&mut self.stream).poll_read(cx, buffer)
    }
}

impl AsyncWrite for ShutdownIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.stopping.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::ErrorKind::ConnectionAborted.into()));
        }
        Pin::new(&mut self.stream).poll_write(cx, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.stopping.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::ErrorKind::ConnectionAborted.into()));
        }
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod access_tests {
    use super::same_http_origin;

    #[test]
    fn direct_http_origin_matches_the_request_host_only() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "localhost:43123".parse().unwrap());
        assert!(same_http_origin(
            &headers,
            &"http://localhost:43123".parse().unwrap()
        ));
        for origin in [
            "https://localhost:43123",
            "http://localhost:43124",
            "http://untrusted.invalid",
        ] {
            assert!(!same_http_origin(&headers, &origin.parse().unwrap()));
        }
    }
}
