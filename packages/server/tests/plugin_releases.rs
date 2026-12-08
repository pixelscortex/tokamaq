//! Public release assets -> authenticated HTTP controls -> real plugin calls.
#![cfg(debug_assertions)]

use axum::{
    Router,
    body::Body,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
    routing::get,
};
use flate2::{Compression, write::GzEncoder};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

const OWNER: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const MEMBER: &str = "member-test-key";
const ORIGIN: &str = "http://127.0.0.1:1420";
const REPO: &str = "example/plugins";

#[tokio::test]
async fn release_installation_rolls_back_and_removal_respects_dependencies() {
    let temp = tempfile::tempdir().unwrap();
    let files = build_fixtures(temp.path());
    let mut assets = Assets::default();
    assets.add("v1", &[files.a.clone(), files.b.clone()]);
    assets.add("v2", std::slice::from_ref(&files.upgrade));
    assets.add("added-permissions", &[files.added_permissions]);
    assets.add("slow", std::slice::from_ref(&files.upgrade));
    let mut bad_hash = files.upgrade.clone();
    bad_hash.entry["sha256"] = json!("0".repeat(64));
    assets.add("bad-hash", &[bad_hash]);
    assets.add("bad-api", &[files.bad_api]);
    assets.add("broken", &[files.a.clone(), files.broken]);
    for (tag, path, kind) in [
        ("symlink", "link", tar::EntryType::Symlink),
        ("traversal", "../escaped", tar::EntryType::Regular),
    ] {
        assets.add(
            tag,
            &[Asset::new("b", "1.0.0", &[], malformed_tar(path, kind))],
        );
    }
    let releases = spawn_releases(assets.clone()).await;
    let server = Server::start(temp.path(), &releases).await;

    assert_access(&server).await;
    assert_project_refused(&server).await;
    assert_install_and_upgrade(&server, &assets).await;
    let (status, result) = server.install(Some("added-permissions"), &["b"]).await;
    assert_eq!(status, 422, "{result}");
    let reason = result["results"][0]["reason"].as_str().unwrap();
    assert!(
        reason.contains("functions:call, caller-grants:manage"),
        "{reason}"
    );
    assert_eq!(
        server
            .call("query", "b/ops:releaseVersion", json!({}))
            .await["Ok"],
        "second"
    );
    assert_failed_upgrades(&server, &assets, temp.path()).await;
    let file = store_plugin_data(&server).await;
    let server = assert_swap_recovery(server, temp.path(), &releases, &file).await;
    assert_failed_removal(&server, temp.path(), &file).await;
    assert_removal(server, temp.path(), &releases).await;
}

async fn assert_project_refused(server: &Server) {
    let folder = server.plugins.join("b");
    fs::create_dir(&folder).unwrap();
    let source = folder.join("source.ts");
    fs::write(&source, "export const original = true;").unwrap();
    // Exercise both a folder whose purpose is unknown and a known project.
    for project in [false, true] {
        let package = folder.join("package.json");
        if project {
            fs::write(&package, r#"{"name":"b"}"#).unwrap();
        }
        let (status, result) = server.install(None, &["a"]).await;
        assert_eq!(status, 422, "{result}");
        assert_eq!(
            result["results"][1]["reason"],
            "b is installed from a project folder; remove it by hand first"
        );
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            "export const original = true;"
        );
        assert!(!server.plugins.join("a").exists());
        if project {
            assert_eq!(fs::read_to_string(&package).unwrap(), r#"{"name":"b"}"#);
            fs::remove_file(package).unwrap();
        }
    }
    fs::remove_file(source).unwrap();
    fs::remove_dir(folder).unwrap();
}

fn state_key() -> Value {
    json!({"plugin":"b","key":"draft"})
}

async fn store_plugin_data(server: &Server) -> String {
    let mut state = state_key();
    state["value"] = json!("saved draft");
    assert_eq!(
        server
            .call("mutation", "tokamaq:writeWindowState", state)
            .await,
        json!({"Ok":null})
    );
    let upload = server.call("mutation", "b/ops:openUpload", json!({})).await;
    let path = upload["Ok"]["url"]
        .as_str()
        .unwrap_or_else(|| panic!("{upload}"));
    let (status, file) = reply(
        server
            .client
            .post(format!("{}{path}", server.base))
            .header("content-type", "text/plain")
            .body("saved content"),
    )
    .await;
    assert_eq!(status, 200, "{file}");
    file["id"].as_str().unwrap().to_owned()
}

async fn assert_plugin_data(server: &Server, file: &str) {
    assert_eq!(
        server
            .call("query", "tokamaq:readWindowState", state_key())
            .await["Ok"],
        json!({"value":"saved draft"})
    );
    let response = server
        .client
        .get(format!("{}/storage/files/{file}", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.text().await.unwrap(), "saved content");
}

fn interrupted_swap(root: &Path, plugins: &Path) {
    let backup = plugins.join(".plugin-backup-ABC123");
    fs::create_dir(&backup).unwrap();
    fs::write(
        root.join(".plugin-swap.json"),
        json!({"root":plugins, "backup":backup.file_name().unwrap().to_str().unwrap(), "originals":["b"]})
            .to_string(),
    )
    .unwrap();
    fs::rename(plugins.join("b"), backup.join("old-0")).unwrap();
    fs::create_dir(plugins.join(".install-ABC123")).unwrap();
    fs::create_dir(plugins.join(".plugin-backup-DEF456")).unwrap();
}

fn assert_swap_cleaned(root: &Path, plugins: &Path) {
    assert!(!root.join(".plugin-swap.json").exists());
    assert_eq!(fs::read_dir(plugins).unwrap().count(), 2);
    assert!(plugins.join("b/manifest.json").is_file());
}

async fn assert_swap_recovery(server: Server, root: &Path, releases: &str, file: &str) -> Server {
    let plugins = server.plugins.clone();
    server.stop().await;
    interrupted_swap(root, &plugins);

    let server = Server::start(root, releases).await;
    assert_swap_cleaned(root, &plugins);
    assert_eq!(
        server
            .call("query", "b/ops:releaseVersion", json!({}))
            .await["Ok"],
        "second"
    );
    assert_plugin_data(&server, file).await;

    assert_eq!(server.install(Some("v2"), &["b"]).await.0, 200);
    interrupted_swap(root, &plugins);
    let (status, result) = server.install(Some("v2"), &["b"]).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["results"][0]["status"], "unchanged");
    assert_swap_cleaned(root, &plugins);
    assert_plugin_data(&server, file).await;
    server
}

async fn assert_failed_removal(server: &Server, root: &Path, file: &str) {
    let healthy = server.catalog().await;
    let sources = root.join("plugin-sources.json");
    let saved = fs::read(&sources).unwrap();
    fs::remove_file(&sources).unwrap();
    fs::create_dir(&sources).unwrap();

    let (status, result) = server.remove(&["a", "b"]).await;
    assert_eq!(status, 422, "{result}");
    assert!(
        result["results"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("plugin sources")
    );
    assert_eq!(server.catalog().await, healthy);
    assert!(server.plugins.join("b/manifest.json").is_file());
    assert_plugin_data(server, file).await;

    fs::remove_dir(&sources).unwrap();
    fs::write(&sources, saved).unwrap();
}

async fn assert_install_and_upgrade(server: &Server, assets: &Assets) {
    assert_eq!(server.available(Some("redirect")).await.0, 200);
    assert_eq!(server.available(Some("redirect-other-origin")).await.0, 502);
    let (status, index) = server.available(None).await;
    assert_eq!(status, 200);
    assert_eq!(index["formatVersion"], 1);
    assert_eq!(index["release"], "v1");
    assert_eq!(index["tokamaq"]["commit"], "fixture");
    assert_eq!(index["plugins"][0]["installed"], Value::Null);

    let (status, installed) = server.install(None, &["a"]).await;
    assert_eq!(status, 200, "{installed}");
    assert_eq!(
        installed,
        json!({"release":"v1","results":[
            {"id":"a","version":"1.0.0","status":"installed"},
            {"id":"b","version":"1.0.0","status":"installed"}
        ]})
    );
    assert_eq!(
        server
            .call("query", "b/ops:releaseVersion", json!({}))
            .await["Ok"],
        "first"
    );
    assert_eq!(
        server
            .call("mutation", "b/ops:add", json!({"fail":false}))
            .await["Ok"],
        Value::Null
    );
    assert_eq!(
        server.call("query", "b/ops:list", json!({})).await["Ok"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        server.available(Some("v1")).await.1["plugins"][1]["installed"],
        json!({"version":"1.0.0","source":{"repo":REPO,"release":"v1"}})
    );
    assert_eq!(server.page().await, server.catalog().await);
    let requests = assets.hits("b.tar.gz");
    let (_, unchanged) = server.install(None, &[]).await;
    assert_eq!(unchanged["results"][0]["status"], "unchanged");
    assert_eq!(unchanged["results"][1]["status"], "unchanged");
    assert_eq!(assets.hits("b.tar.gz"), requests);

    assert_eq!(
        server.install(Some("v2"), &[]).await,
        (
            200,
            json!({"release":"v2","results":[{"id":"b","version":"1.0.1","status":"installed"}]})
        )
    );
    assert_eq!(
        server
            .call("query", "b/ops:releaseVersion", json!({}))
            .await["Ok"],
        "second"
    );
}

async fn assert_failed_upgrades(server: &Server, assets: &Assets, root: &Path) {
    let healthy = server.catalog().await;
    let b_manifest = server.plugins.join("b/manifest.json");
    let working_manifest = fs::read(&b_manifest).unwrap();

    for (tag, reason) in [
        ("bad-hash", "SHA-256 mismatch"),
        ("bad-api", "Incompatible host API for b"),
        ("broken", "variable name expected"),
        ("symlink", "regular files or directories"),
        ("traversal", "stay inside the plugin folder"),
    ] {
        let (status, rejected) = server.install(Some(tag), &[]).await;
        assert_eq!(status, 422, "{rejected}");
        assert_eq!(rejected["results"][0]["status"], "failed");
        assert!(
            rejected["results"][0]["reason"]
                .as_str()
                .unwrap()
                .to_lowercase()
                .contains(&reason.to_lowercase()),
            "{rejected}"
        );
        assert_eq!(fs::read(&b_manifest).unwrap(), working_manifest);
        assert_eq!(server.catalog().await, healthy);
        assert_eq!(
            server
                .call("query", "b/ops:releaseVersion", json!({}))
                .await["Ok"],
            "second"
        );
    }
    assert!(!server.plugins.join("escaped").exists());
    assert_eq!(server.install(Some("missing"), &[]).await.0, 422);
    assert_eq!(server.install(Some("upstream-error"), &[]).await.0, 502);
    let slow = server.post("/plugins/install", json!({"repo":REPO,"tag":"slow"}));
    let request = tokio::spawn(reply(slow));
    tokio::time::timeout(Duration::from_secs(5), assets.slow_started.notified())
        .await
        .unwrap();
    let (status, busy) = server.remove(&["a"]).await;
    assert_eq!(status, 409, "{busy}");
    assets.resume_slow.notify_one();
    assert_eq!(request.await.unwrap().0, 200);

    let output = server
        .cli(root, &["install", REPO, "--tag", "bad-hash", "b"])
        .await;
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stdout).starts_with("b 1.0.1: failed:"),
        "{}",
        String::from_utf8_lossy(&output.stderr),
    );
}

async fn assert_removal(server: Server, root: &Path, releases: &str) {
    let b_manifest = server.plugins.join("b/manifest.json");
    let working_manifest = fs::read(&b_manifest).unwrap();
    let healthy = server.catalog().await;

    let (status, blocked) = server.remove(&["b"]).await;
    assert_eq!(status, 422, "{blocked}");
    assert!(
        blocked["results"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("required by a")
    );
    assert_eq!(server.catalog().await, healthy);

    server.stop().await;
    let server = Server::start(root, releases).await;
    assert_eq!(server.catalog().await, healthy);
    let mut edited = working_manifest;
    edited.push(b'\n');
    fs::write(&b_manifest, edited).unwrap();
    assert_eq!(
        server
            .post("/plugins/b/reload", json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        server.available(Some("v2")).await.1["plugins"][0]["installed"],
        json!({"version":"1.0.1"})
    );

    let (status, removed) = server.remove(&["a", "b"]).await;
    assert_eq!(status, 200, "{removed}");
    assert_eq!(
        removed,
        json!({"results":[{"id":"a","status":"removed"},{"id":"b","status":"removed"}],
        "note":"Plugin table rows are kept."})
    );
    assert_eq!(fs::read_dir(&server.plugins).unwrap().count(), 0);
    assert_eq!(server.catalog().await["plugins"], json!([]));
    assert!(
        server
            .call("query", "b/ops:releaseVersion", json!({}))
            .await["Err"]
            .is_string()
    );
    assert_eq!(server.install(Some("v1"), &["b"]).await.0, 200);
    assert_eq!(
        server.call("query", "b/ops:list", json!({})).await["Ok"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    server.stop().await;
}

async fn assert_access(server: &Server) {
    for (method, path) in [
        (
            reqwest::Method::GET,
            "/plugins/available?repo=example/plugins",
        ),
        (reqwest::Method::POST, "/plugins/install"),
        (reqwest::Method::POST, "/plugins/remove"),
        (reqwest::Method::POST, "/plugins/b/reload"),
    ] {
        let request = || {
            server
                .client
                .request(method.clone(), format!("{}{path}", server.base))
        };
        let response = request()
            .bearer_auth(MEMBER)
            .header("origin", ORIGIN)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        assert_eq!(response.headers()["access-control-allow-origin"], ORIGIN);
        let response = request()
            .bearer_auth(OWNER)
            .header("origin", "https://other.example")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        assert!(
            !response
                .headers()
                .contains_key("access-control-allow-origin")
        );
        let requested_headers = if method == reqwest::Method::GET {
            "authorization"
        } else {
            "authorization,content-type"
        };
        let response = server
            .client
            .request(reqwest::Method::OPTIONS, format!("{}{path}", server.base))
            .header("origin", ORIGIN)
            .header("access-control-request-method", method.as_str())
            .header("access-control-request-headers", requested_headers)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 204);
        assert_eq!(response.headers()["access-control-allow-origin"], ORIGIN);
        let allows = |name, value: &str| {
            response.headers()[name]
                .to_str()
                .unwrap()
                .split(',')
                .any(|allowed| allowed.trim().eq_ignore_ascii_case(value))
        };
        assert!(allows("access-control-allow-methods", method.as_str()));
        for header in requested_headers.split(',') {
            assert!(allows("access-control-allow-headers", header));
        }
    }
    let invalid = server
        .post("/plugins/install", json!({"repo":"x/../y"}))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), 400);
    assert_eq!(server.remove(&["auth"]).await.0, 400);
}

struct Server {
    process: tokio::process::Child,
    client: reqwest::Client,
    address: std::net::SocketAddr,
    base: String,
    plugins: PathBuf,
}

impl Server {
    async fn start(root: &Path, releases: &str) -> Self {
        let plugins = root.join("plugins");
        let web = root.join("web");
        fs::create_dir_all(&plugins).unwrap();
        fs::create_dir_all(&web).unwrap();
        fs::write(web.join("index.html"), "fixture").unwrap();
        if !root.join("members.json").exists() {
            fs::write(
                root.join("members.json"),
                json!([{
                    "id":"member", "name":"Member", "role":"member", "created_at":1,
                    "token_hash":sha(MEMBER.as_bytes())
                }])
                .to_string(),
            )
            .unwrap();
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let mut process = tokio::process::Command::new(env!("CARGO_BIN_EXE_tokamaq-server"))
            .arg("--plugins")
            .arg(&plugins)
            .arg("--web")
            .arg(web)
            .arg("--data")
            .arg(root.join("store"))
            .arg("--listen")
            .arg(address.to_string())
            .env("TOKAMAQ_PLUGIN_RELEASES_URL", releases)
            .env("TOKAMAQ_ACCESS_TOKEN", OWNER)
            .env("TOKAMAQ_ALLOWED_ORIGINS", ORIGIN)
            .env("TOKAMAQ_PUBLIC_URL", format!("http://{address}"))
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let base = format!("http://{address}");
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                assert!(
                    process.try_wait().unwrap().is_none(),
                    "Server exited during startup"
                );
                if client
                    .get(format!("{base}/health"))
                    .send()
                    .await
                    .is_ok_and(|response| response.status().is_success())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("Server startup timed out");
        Self {
            process,
            client,
            address,
            base,
            plugins,
        }
    }

    async fn stop(mut self) {
        let _ = self
            .client
            .post(format!("{}/shutdown", self.base))
            .bearer_auth(OWNER)
            .send()
            .await;
        let status = tokio::time::timeout(Duration::from_secs(10), self.process.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
    }

    fn post(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}{path}", self.base))
            .bearer_auth(OWNER)
            .header("origin", ORIGIN)
            .json(&body)
    }

    async fn cli(&self, root: &Path, args: &[&str]) -> std::process::Output {
        let directory = root.join("cli");
        fs::create_dir_all(&directory).unwrap();
        let token = directory.join("server.token");
        fs::write(&token, OWNER).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        }
        fs::write(
            directory.join("server.json"),
            json!({"url":format!("ws://{}/ws",self.address)}).to_string(),
        )
        .unwrap();
        tokio::process::Command::new(env!("CARGO_BIN_EXE_tokamaq-server"))
            .arg("plugin")
            .args(args)
            .env("TOKAMAQ_SERVER_DIR", directory)
            .output()
            .await
            .unwrap()
    }

    async fn install(&self, tag: Option<&str>, ids: &[&str]) -> (u16, Value) {
        reply(self.post(
            "/plugins/install",
            json!({"repo":REPO,"tag":tag,"plugins":ids}),
        ))
        .await
    }

    async fn remove(&self, ids: &[&str]) -> (u16, Value) {
        reply(self.post("/plugins/remove", json!({"plugins":ids}))).await
    }

    async fn available(&self, tag: Option<&str>) -> (u16, Value) {
        let mut url = reqwest::Url::parse(&format!("{}/plugins/available", self.base)).unwrap();
        url.query_pairs_mut().append_pair("repo", REPO);
        if let Some(tag) = tag {
            url.query_pairs_mut().append_pair("tag", tag);
        }
        reply(
            self.client
                .get(url)
                .bearer_auth(OWNER)
                .header("origin", ORIGIN),
        )
        .await
    }

    async fn catalog(&self) -> Value {
        let (status, value) = reply(
            self.client
                .get(format!("{}/plugins", self.base))
                .bearer_auth(OWNER),
        )
        .await;
        assert_eq!(status, 200);
        value
    }

    async fn call(&self, kind: &str, name: &str, args: Value) -> Value {
        self.ws(json!({"type":kind,"id":1,"name":name,"args":args}))
            .await
    }

    async fn page(&self) -> Value {
        let mut text = String::new();
        let mut reply = self.ws(json!({"type":"plugins","id":1})).await;
        loop {
            let page = &reply["Ok"];
            text.push_str(page["text"].as_str().expect("Catalog page"));
            if page["done"] == true {
                return serde_json::from_str(&text).unwrap();
            }
            reply = self.ws(json!({"type":"pluginspage","id":1,"offset":page["next"],"revision":page["revision"]})).await;
        }
    }

    async fn ws(&self, payload: Value) -> Value {
        let mut request = format!("ws://{}/ws", self.address)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {OWNER}").parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket
            .send(Message::Text(payload.to_string().into()))
            .await
            .unwrap();
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str::<Value>(message.to_text().unwrap()).unwrap()["result"].clone()
    }
}

async fn reply(request: reqwest::RequestBuilder) -> (u16, Value) {
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let body = response.text().await.unwrap();
    (
        status,
        serde_json::from_str(&body).unwrap_or_else(|error| panic!("{status} {body}: {error}")),
    )
}

#[derive(Clone, Default)]
struct Assets {
    files: BTreeMap<String, Arc<Vec<u8>>>,
    hits: Arc<Mutex<BTreeMap<String, usize>>>,
    slow_started: Arc<tokio::sync::Notify>,
    resume_slow: Arc<tokio::sync::Notify>,
}

impl Assets {
    fn add(&mut self, tag: &str, assets: &[Asset]) {
        let prefix = format!("/{REPO}/releases/download/{tag}");
        let index = json!({
            "formatVersion":1, "release":tag, "tokamaq":{"commit":"fixture"},
            "plugins":assets.iter().map(|asset| &asset.entry).collect::<Vec<_>>()
        });
        self.files.insert(
            format!("{prefix}/plugins.json"),
            Arc::new(index.to_string().into_bytes()),
        );
        for asset in assets {
            let file = asset.entry["file"].as_str().unwrap();
            self.files
                .insert(format!("{prefix}/{file}"), asset.bytes.clone());
        }
    }

    fn hits(&self, asset: &str) -> usize {
        *self.hits.lock().unwrap().get(asset).unwrap_or(&0)
    }
}

async fn spawn_releases(assets: Assets) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/{*asset}", get(serve_asset))
        .with_state(assets);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

async fn serve_asset(State(assets): State<Assets>, uri: Uri, headers: HeaderMap) -> Response {
    assert!(!headers.contains_key("authorization"));
    assert!(!headers.contains_key("cookie"));
    assert_eq!(headers["user-agent"], "tokamaq-server");
    let path = uri
        .path()
        .replace("/releases/latest/download/", "/releases/download/v1/");
    if let Some(location) = if path.ends_with("/redirect/plugins.json") {
        Some("/example/plugins/releases/download/v1/plugins.json")
    } else if path.ends_with("/redirect-other-origin/plugins.json") {
        Some("http://127.0.0.1:1/example/plugins/releases/download/v1/plugins.json")
    } else {
        None
    } {
        return Response::builder()
            .status(StatusCode::FOUND)
            .header("location", location)
            .body(Body::empty())
            .unwrap();
    }
    if path.ends_with("/upstream-error/plugins.json") {
        return Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .body(Body::empty())
            .unwrap();
    }
    if path.ends_with("/slow/plugins.json") {
        assets.slow_started.notify_one();
        assets.resume_slow.notified().await;
    }
    let name = path.rsplit('/').next().unwrap();
    *assets.hits.lock().unwrap().entry(name.into()).or_default() += 1;
    let (status, body) = assets.files.get(&path).map_or_else(
        || (StatusCode::NOT_FOUND, Body::empty()),
        |bytes| (StatusCode::OK, Body::from(bytes.as_ref().clone())),
    );
    Response::builder().status(status).body(body).unwrap()
}

#[derive(Clone)]
struct Asset {
    entry: Value,
    bytes: Arc<Vec<u8>>,
}

impl Asset {
    fn new(id: &str, version: &str, depends: &[&str], bytes: Vec<u8>) -> Self {
        Self {
            entry: json!({"id":id,"version":version,"depends":depends,"file":format!("{id}.tar.gz"),
                "sha256":sha(&bytes),"size":bytes.len()}),
            bytes: Arc::new(bytes),
        }
    }
}

struct Fixtures {
    a: Asset,
    b: Asset,
    upgrade: Asset,
    added_permissions: Asset,
    bad_api: Asset,
    broken: Asset,
}

fn build_fixtures(root: &Path) -> Fixtures {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let relative = "packages/server/tests/fixtures/plugins";
    let fixtures = root.join(relative);
    copy_fixture(&repo.join(relative), &fixtures);
    fs::write(
        fixtures.join("b/api.ts"),
        format!(
            "{}\nexport {{ releaseVersion, openUpload }} from \"./src/server/ops\";\n",
            fs::read_to_string(fixtures.join("b/api.ts")).unwrap()
        ),
    )
    .unwrap();
    let ops = fixtures.join("b/src/server/ops.ts");
    fs::write(
        fixtures.join("b/src/server/schema.ts"),
        r#"import { defineSchema, defineTable, v } from "@tokamaq/sdk";
        export default defineSchema({
            items: defineTable({ source: v.string() }),
            attachments: defineTable({ file: v.file() }),
        });"#,
    )
    .unwrap();
    let original_ops = format!(
        "{}
export const openUpload = mutation({{handler: (ctx) => ctx.storage.upload(\"attachments.file\")}});
",
        fs::read_to_string(&ops).unwrap()
    );
    let config = fixtures.join("b/vite.config.ts");
    let original_config = fs::read_to_string(&config).unwrap();
    for rel in ["packages/build", "app", "tsconfig.json"] {
        link(&repo.join(rel).canonicalize().unwrap(), &root.join(rel));
    }
    fs::write(
        &ops,
        format!(
            "{original_ops}\nexport const releaseVersion = query({{handler: () => \"first\"}});\n"
        ),
    )
    .unwrap();
    for id in ["a", "b"] {
        build(&repo, &fixtures.join(id));
    }
    let a = Asset::new(
        "a",
        "1.0.0",
        &["b", "auth", "tokamaq.host"],
        archive(&fixtures.join("a/dist")),
    );
    let dist = fixtures.join("b/dist");
    let b = Asset::new("b", "1.0.0", &[], archive(&dist));
    fs::write(
        &ops,
        format!(
            "{original_ops}\nexport const releaseVersion = query({{handler: () => \"second\"}});\n"
        ),
    )
    .unwrap();
    fs::write(&config, original_config.replace("1.0.0", "1.0.1")).unwrap();
    build(&repo, &fixtures.join("b"));
    let upgrade = Asset::new("b", "1.0.1", &[], archive(&dist));
    let [added_permissions, bad_api, broken] = alternate_upgrades(&dist);
    Fixtures {
        a,
        b,
        upgrade,
        added_permissions,
        bad_api,
        broken,
    }
}

fn alternate_upgrades(dist: &Path) -> [Asset; 3] {
    let manifest_file = dist.join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&manifest_file).unwrap()).unwrap();
    let mut expanded = manifest.clone();
    expanded["plugin"]["version"] = json!("1.0.2");
    expanded["plugin"]["permissions"] = json!(["functions:call", "caller-grants:manage"]);
    fs::write(dist.join("manifest.json"), expanded.to_string()).unwrap();
    let added_permissions = Asset::new("b", "1.0.2", &[], archive(dist));
    let mut bad_manifest = manifest.clone();
    bad_manifest["plugin"]["api"] = json!("tokamaq@>=999.0.0");
    fs::write(&manifest_file, bad_manifest.to_string()).unwrap();
    let bad_api = Asset::new("b", "1.0.1", &[], archive(dist));
    let bad_js = b"export const = ;";
    fs::write(dist.join("transactions.js"), bad_js).unwrap();
    manifest["hashes"]["transactions.js"] = json!(sha(bad_js));
    fs::write(&manifest_file, manifest.to_string()).unwrap();
    let broken = Asset::new("b", "1.0.1", &[], archive(dist));
    [added_permissions, bad_api, broken]
}

fn build(repo: &Path, plugin: &Path) {
    let output = Command::new("proto")
        .args(["run", "bun", "--", "packages/build/src/build.ts"])
        .arg(plugin)
        .current_dir(repo)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn copy_fixture(source: &Path, dest: &Path) {
    fs::create_dir_all(dest).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if matches!(
            name.to_str(),
            Some("dist" | "node_modules" | ".tokamaq" | ".tokamak")
        ) {
            continue;
        }
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            copy_fixture(&entry.path(), &dest.join(name));
        } else if kind.is_file() {
            fs::copy(entry.path(), dest.join(name)).unwrap();
        }
    }
}

#[cfg(unix)]
fn link(source: &Path, dest: &Path) {
    std::os::unix::fs::symlink(source, dest).unwrap();
}

#[cfg(windows)]
fn link(source: &Path, dest: &Path) {
    if source.is_dir() {
        std::os::windows::fs::symlink_dir(source, dest).unwrap();
    } else {
        std::os::windows::fs::symlink_file(source, dest).unwrap();
    }
}

fn archive(dist: &Path) -> Vec<u8> {
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    tar.append_dir_all(".", dist).unwrap();
    tar.into_inner().unwrap().finish().unwrap()
}

fn malformed_tar(path: &str, kind: tar::EntryType) -> Vec<u8> {
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.as_mut_bytes()[..path.len()].copy_from_slice(path.as_bytes());
    header.set_entry_type(kind);
    header.set_mode(0o644);
    header.set_size(0);
    if kind.is_symlink() {
        header.set_link_name("outside").unwrap();
    }
    header.set_cksum();
    tar.append(&header, std::io::empty()).unwrap();
    tar.into_inner().unwrap().finish().unwrap()
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
