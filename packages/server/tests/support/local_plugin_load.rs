use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use engine::{Pool, PoolConfig};
use serde_json::{Value, json};
use server::{
    Event, Server, Session,
    data::{DataSpace, Database, Storage, Table, json_object},
    websocket::{self, HostedWeb, LocalAccess},
};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, sync::oneshot};

const CONTROL: &str = "temporary-runner-plugin-credential";
const OWNER: &str = "temporary-runner-owner-credential";

struct Workspace {
    root: tempfile::TempDir,
    plugins: PathBuf,
}

impl Workspace {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let plugins = root.path().join("plugins");
        fs::create_dir(&plugins).unwrap();
        Self { root, plugins }
    }

    fn database(&self) -> impl Future<Output = server::data::Result<Database>> {
        Database::open(Storage::Disk(self.root.path().join("database")))
    }

    async fn start(&self) -> Runner {
        self.serve(self.database().await.unwrap()).await
    }

    async fn serve(&self, database: Database) -> Runner {
        self.serve_mode(database, false).await
    }

    async fn serve_mode(&self, database: Database, hosted: bool) -> Runner {
        let pool = Arc::new(Pool::new(PoolConfig::default()).unwrap());
        let server = Arc::new(
            Server::load_plugins(database, pool, &self.plugins)
                .await
                .unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (stop, stopped) = oneshot::channel();
        let access = LocalAccess {
            token: OWNER.into(),
            identity: json!({}),
        };
        let shutdown = async {
            let _ = stopped.await;
        };
        let task = if hosted {
            let web = self.root.path().join("web");
            fs::create_dir(&web).unwrap();
            fs::write(web.join("index.html"), "<html></html>").unwrap();
            let web = HostedWeb::configure(Some(web), listener.local_addr().unwrap()).unwrap();
            tokio::spawn(websocket::serve_with_web(
                listener,
                server.clone(),
                shutdown,
                Some(access),
                web,
            ))
        } else {
            tokio::spawn(websocket::serve_runner(
                listener,
                server.clone(),
                shutdown,
                access,
                CONTROL.into(),
                axum::routing::get(|| async {}),
                false,
            ))
        };
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        Runner {
            server,
            url,
            client,
            stop,
            task,
        }
    }

    fn build(&self, name: &str, plugin: Value, schema: Option<Value>) -> PathBuf {
        let folder = self.root.path().join(name);
        fs::create_dir(&folder).unwrap();
        let mut hashes = json!({});
        for (name, contents) in [("ui.js", "export {};"), ("ui.js.map", "{}")] {
            write_asset(&folder, &mut hashes, name, contents);
        }
        let mut entries = json!({"ui": {"code":"ui.js", "map":"ui.js.map"}});
        if let Some(schema) = schema {
            let backend =
                format!("export const describe = () => ({{schema:{schema}, functions:[]}});");
            for (name, contents) in [
                ("backend.js", backend.as_str()),
                ("backend.js.map", "{}"),
                ("api.ts", ""),
            ] {
                write_asset(&folder, &mut hashes, name, contents);
            }
            entries["server"] =
                json!({"code":"backend.js", "map":"backend.js.map", "api":"api.ts"});
        }
        fs::write(
            folder.join("manifest.json"),
            json!({
                "formatVersion":1, "plugin":plugin, "hashes":hashes, "entries":entries
            })
            .to_string(),
        )
        .unwrap();
        folder
    }
}

fn write_asset(root: &Path, hashes: &mut Value, name: &str, contents: &str) {
    fs::write(root.join(name), contents).unwrap();
    hashes[name] = format!("{:x}", Sha256::digest(contents)).into();
}

struct Runner {
    server: Arc<Server>,
    url: String,
    client: reqwest::Client,
    stop: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Runner {
    fn request(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        self.client.post(format!("{}{path}", self.url)).json(&body)
    }
    async fn load(&self, folder: &Path, expected: u16) -> Value {
        let response = self
            .request("/plugins/local", json!({"folder":folder}))
            .bearer_auth(CONTROL)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let result: Value = response.json().await.unwrap();
        assert_eq!(status, expected, "{result}");
        result
    }
    async fn report(&self, id: &str, message: &str) -> reqwest::StatusCode {
        self.request(
            "/plugins/problems",
            json!({"id":id,"phase":"build","message":message}),
        )
        .bearer_auth(CONTROL)
        .send()
        .await
        .unwrap()
        .status()
    }

    async fn catalog(&self) -> Value {
        self.client
            .get(format!("{}/plugins", self.url))
            .bearer_auth(CONTROL)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn stop(self) {
        self.stop.send(()).unwrap();
        self.task.await.unwrap().unwrap();
        self.server.close().await.unwrap();
    }
}

async fn changed(session: &mut Session) -> (Vec<String>, Value) {
    let event = tokio::time::timeout(Duration::from_secs(5), session.recv())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Event::PluginChanged { plugins, catalog } = event else {
        panic!("{event:?}")
    };
    (plugins, catalog)
}

#[tokio::test]
async fn local_load_replaces_the_revision_and_keeps_the_last_good_on_failure() {
    let workspace = Workspace::new();
    let first = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let broken = workspace.build("broken", json!({"id":"abc","version":"2.0.0"}), None);
    fs::write(broken.join("ui.js"), "does not match its hash").unwrap();
    let replacement = workspace.build("replacement", json!({"id":"abc","version":"2.0.0"}), None);
    let runner = workspace.start().await;
    let mut session = runner.server.connect().await.unwrap();
    let result = runner.load(&first, 200).await;
    assert_eq!(result["id"], "abc");
    let revision = result["revision"].clone();
    assert_eq!(
        changed(&mut session).await,
        (
            vec!["abc".into()],
            json!({"revision":revision,"paged":true})
        )
    );
    let live = workspace.plugins.join("abc/manifest.json");
    let old = fs::read(&live).unwrap();

    let result = runner.load(&broken, 422).await;
    assert!(result["error"].as_str().unwrap().contains("hash mismatch"));
    assert_eq!(
        changed(&mut session).await,
        (vec![], json!({"revision":revision,"paged":true}))
    );
    let catalog = runner.catalog().await;
    assert_eq!(catalog["problems"]["abc"]["phase"], "load");
    assert_eq!(catalog["problems"]["abc"]["message"], result["error"]);
    assert!(catalog["problems"]["abc"]["at"].as_u64().unwrap() > 0);
    assert_eq!(catalog["revision"], revision);
    assert_eq!(fs::read(&live).unwrap(), old);

    let result = runner.load(&replacement, 200).await;
    assert_ne!(result["revision"], revision);
    assert_eq!(changed(&mut session).await.0, ["abc"]);
    let catalog = runner.catalog().await;
    assert_eq!(catalog["revision"], result["revision"]);
    assert_eq!(catalog["problems"], json!({}));
    assert_ne!(fs::read(&live).unwrap(), old);
    runner.stop().await;
}

#[tokio::test]
async fn local_load_refuses_permission_changes_and_cannot_disable_a_dependent() {
    let workspace = Workspace::new();
    let first = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let dependent = workspace.build(
        "dependent",
        json!({"id":"dependent","version":"1.0.0","depends":{"abc":"^1"}}),
        None,
    );
    let changed = workspace.build(
        "permission",
        json!({"id":"abc","version":"1.0.0","permissions":["net:example.com"]}),
        None,
    );
    let upgrade = workspace.build("upgrade", json!({"id":"abc","version":"2.0.0"}), None);
    let runner = workspace.start().await;
    runner.load(&first, 200).await;
    let stable = runner.load(&dependent, 200).await["revision"].clone();
    let live = workspace.plugins.join("abc/manifest.json");
    let old = fs::read(&live).unwrap();
    assert!(
        runner.load(&changed, 422).await["error"]
            .as_str()
            .unwrap()
            .contains("bump its version")
    );
    assert!(
        runner.load(&upgrade, 422).await["error"]
            .as_str()
            .unwrap()
            .contains("dependent")
    );
    let catalog = runner.catalog().await;
    assert_eq!(catalog["revision"], stable);
    assert_eq!(catalog["plugins"].as_array().unwrap().len(), 2);
    assert_eq!(fs::read(live).unwrap(), old);
    runner.stop().await;
}

#[tokio::test]
async fn local_load_refuses_an_index_backfill_that_cannot_preserve_rows() {
    let workspace = Workspace::new();
    let database = workspace.database().await.unwrap();
    let table = DataSpace::plugin("abc")
        .unwrap()
        .table(&Table::new("notes").unwrap())
        .unwrap();
    let mut tx = database.begin().await.unwrap();
    for _ in 0..2 {
        let row = json_object(&json!({"label":"duplicate"})).unwrap();
        tx.insert(&table, row).await.unwrap();
    }
    tx.commit().await.unwrap();
    let plugin = json!({"id":"abc","version":"1.0.0"});
    let schema = |indexes| {
        json!({"tables":{"notes":{
            "description":{"kind":"object","fields":{"label":{"kind":"string"}}},
            "indexes":indexes
        }}})
    };
    let first = workspace.build("first", plugin.clone(), Some(schema(json!([]))));
    let changed = workspace.build(
        "changed",
        plugin,
        Some(schema(json!([
            {"name":"unique_labels","fields":["label"],"unique":true}
        ]))),
    );
    let runner = workspace.serve(database).await;
    let first = runner.load(&first, 200).await;
    let live = workspace.plugins.join("abc/manifest.json");
    let old = fs::read(&live).unwrap();
    let refused = runner.load(&changed, 422).await;
    assert!(
        refused["error"].as_str().unwrap().contains("unique_labels"),
        "{refused}"
    );
    assert_eq!(runner.catalog().await["revision"], first["revision"]);
    assert_eq!(fs::read(live).unwrap(), old);
    assert!(!workspace.root.path().join(".plugin-swap.json").exists());
    runner.stop().await;
}

#[tokio::test]
async fn startup_reverts_an_interrupted_local_swap_even_after_placing_the_candidate() {
    let workspace = Workspace::new();
    let first = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let next = workspace.build("next", json!({"id":"abc","version":"2.0.0"}), None);
    let runner = workspace.start().await;
    let result = runner.load(&first, 200).await;
    runner.stop().await;

    let backup = workspace.plugins.join(".plugin-backup-ABC123");
    fs::create_dir(&backup).unwrap();
    let target = workspace.plugins.join("abc");
    fs::rename(&target, backup.join("old-0")).unwrap();
    fs::rename(next, &target).unwrap();
    let journal = workspace.root.path().join(".plugin-swap.json");
    fs::write(
        &journal,
        json!({
            "root":workspace.plugins, "backup":".plugin-backup-ABC123",
            "originals":["abc"], "local":{"id":"abc","source":null,"order":["abc"]}
        })
        .to_string(),
    )
    .unwrap();

    let runner = workspace.start().await;
    assert_eq!(runner.catalog().await["revision"], result["revision"]);
    assert_eq!(
        runner.catalog().await["plugins"][0]["plugin"]["version"],
        "1.0.0"
    );
    assert!(!journal.exists());
    assert!(!backup.exists());
    runner.stop().await;
}

#[tokio::test]
async fn local_control_rejects_unauthenticated_and_browser_callers() {
    let workspace = Workspace::new();
    let runner = workspace.start().await;
    for (path, body) in [
        ("/plugins/local", json!({"folder":"/not-opened"})),
        (
            "/plugins/problems",
            json!({"id":"abc","phase":"build","message":"not recorded"}),
        ),
    ] {
        let request = || runner.request(path, body.clone());
        assert_eq!(request().send().await.unwrap().status(), 401);
        assert_eq!(
            request()
                .bearer_auth(CONTROL)
                .header("origin", "http://127.0.0.1:1420")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    assert_eq!(runner.catalog().await["problems"], json!({}));
    runner.stop().await;
}

#[tokio::test]
async fn build_problem_updates_the_catalog_without_retiring_the_working_build() {
    let workspace = Workspace::new();
    let first = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let runner = workspace.start().await;
    let revision = runner.load(&first, 200).await["revision"].clone();
    let mut session = runner.server.connect().await.unwrap();

    let response = runner
        .request(
            "/plugins/problems",
            json!({
                "id":"abc", "phase":"build", "message":"src/server/hello.ts:1: bad syntax"
            }),
        )
        .bearer_auth(CONTROL)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        changed(&mut session).await,
        (vec![], json!({"revision":revision,"paged":true}))
    );
    let catalog = runner.catalog().await;
    assert_eq!(catalog["problems"]["abc"]["phase"], "build");
    assert_eq!(catalog["revision"], revision);

    let result = runner.load(&first, 200).await;
    assert_eq!(result["revision"], revision);
    assert_eq!(
        changed(&mut session).await,
        (vec![], json!({"revision":revision,"paged":true}))
    );
    assert_eq!(runner.catalog().await["problems"], json!({}));
    runner.stop().await;
}

#[tokio::test]
async fn hosted_server_does_not_mount_local_plugin_routes() {
    let workspace = Workspace::new();
    let runner = workspace
        .serve_mode(workspace.database().await.unwrap(), true)
        .await;
    for (path, body) in [
        ("/plugins/local", json!({"folder":"/not-opened"})),
        (
            "/plugins/problems",
            json!({"id":"abc","phase":"build","message":"not recorded"}),
        ),
    ] {
        let response = runner
            .request(path, body)
            .bearer_auth(OWNER)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 404, "{path}");
    }
    runner.stop().await;
}

#[tokio::test]
async fn local_routes_limit_json_and_keep_only_the_latest_bounded_problems() {
    let runner = Workspace::new();
    let server = runner.start().await;
    assert_eq!(server.report("invalid/id", "bad").await, 400);
    let oversize = "x".repeat(128 * 1024);
    assert_eq!(server.report("large", &oversize).await, 413);
    assert_eq!(
        server
            .request("/plugins/local", json!({"folder":oversize}))
            .bearer_auth(CONTROL)
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    assert_eq!(server.catalog().await["problems"], json!({}));

    let message = "a".repeat(64 * 1024 - 1) + "é";
    assert_eq!(server.report("utf", &message).await, 200);
    let catalog = server.catalog().await;
    let problem = &catalog["problems"]["utf"];
    assert_eq!(problem["truncated"], true);
    assert_eq!(problem["message"], &message[..64 * 1024 - 1]);

    for id in 0..64 {
        assert_eq!(server.report(&format!("abc-{id}"), "small").await, 200);
    }
    assert_eq!(server.report("abc-0", "updated").await, 200);
    assert_eq!(server.report("new", "small").await, 200);
    let catalog = server.catalog().await;
    let problems = catalog["problems"].as_object().unwrap();
    assert_eq!(problems.len(), 64);
    assert!(!problems.contains_key("utf"));
    assert!(!problems.contains_key("abc-1"));
    assert_eq!(problems["abc-0"]["message"], "updated");
    assert!(problems["abc-0"].get("truncated").is_none());
    server.stop().await;
}

#[tokio::test]
async fn manual_reload_clears_the_report_for_an_unchanged_build() {
    let workspace = Workspace::new();
    let first = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let runner = workspace.start().await;
    runner.load(&first, 200).await;
    assert_eq!(runner.report("abc", "failed build").await, 200);
    let response = runner
        .request("/plugins/abc/reload", json!({}))
        .bearer_auth(CONTROL)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(runner.catalog().await["problems"], json!({}));
    runner.stop().await;
}

#[tokio::test]
async fn local_load_bounds_a_large_asset_and_stages_the_verified_bytes() {
    let workspace = Workspace::new();
    let source = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let runner = workspace.start().await;
    let ui = source.join("ui.js");
    let bytes = fs::read(&ui).unwrap();
    runner.load(&source, 200).await;
    assert_eq!(
        fs::read(workspace.plugins.join("abc/ui.js")).unwrap(),
        bytes
    );
    fs::OpenOptions::new()
        .write(true)
        .open(ui)
        .unwrap()
        .set_len(64 * 1024 * 1024 + 1)
        .unwrap();
    let result = runner.load(&source, 422).await;
    assert!(
        result["error"].as_str().unwrap().contains("exceeds 64 MiB"),
        "{result}"
    );
    runner.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn local_load_rejects_nonregular_assets_and_escaping_symlinks() {
    use std::{os::unix::fs::symlink, process::Command};

    let workspace = Workspace::new();
    let source = workspace.build("first", json!({"id":"abc","version":"1.0.0"}), None);
    let runner = workspace.start().await;
    let ui = source.join("ui.js");
    fs::remove_file(&ui).unwrap();
    fs::create_dir(&ui).unwrap();
    let result = runner.load(&source, 422).await;
    assert!(
        result["error"].as_str().unwrap().contains("regular file"),
        "{result}"
    );
    fs::remove_dir(&ui).unwrap();

    let outside = workspace.root.path().join("outside.js");
    fs::write(&outside, "export {};").unwrap();
    symlink(outside, &ui).unwrap();
    let result = runner.load(&source, 422).await;
    assert!(
        result["error"].as_str().unwrap().contains("escapes"),
        "{result}"
    );
    fs::remove_file(&ui).unwrap();

    assert!(Command::new("mkfifo").arg(&ui).status().unwrap().success());
    let result = runner.load(&source, 422).await;
    assert!(
        result["error"].as_str().unwrap().contains("regular file"),
        "{result}"
    );
    runner.stop().await;
}
