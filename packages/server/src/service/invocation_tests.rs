use super::*;
use crate::{
    actions::{NestedCall, caller_grants},
    data::{Storage, Table, Transaction, json_object},
    identity::{AuthContext, CallNote, Identities},
    plugins::Loaded,
};
use engine::{Engine, Limits, PoolConfig, QuickJsEngine};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::atomic::AtomicUsize,
    time::Duration,
};
use tokio::time::timeout;

const BODY: &str = r#"
const object = (fields = {}) => ({kind: "object", fields});
const table = {description: object({value: {kind: "number"}}), indexes: []};
export const describe = () => ({
    schema: {tables: {rows: table, watched: table}},
    triggers: [{name:"watch", table:"watched"}],
    functions: [
        {name:"ops:hook", kind:"mutation", args:object(), returns:{kind:"boolean"}},
        {name:"ops:trigger", kind:"mutation", args:object()},
        {name:"ops:retry", kind:"mutation", args:object({id:{kind:"string"}})},
    ],
});
const insert = (host, table) => host.op("db.insert", {table, value:{value:1}});
export async function invoke({name, args}, host) {
    if (name === "ops:hook") await insert(host, "rows");
    await host.op("test.wait", null);
    if (name === "ops:trigger") await insert(host, "watched");
    if (name === "ops:retry") await host.op("db.patch", {id:args.id, value:{value:1}});
    return true;
}
export async function invoke_trigger(_, host) {
    await insert(host, "rows");
    return null;
}
"#;

const HOOK: &str = r#"
export const describe = () => ({
    schema: {tables: {rows: {description:{kind:"object", fields:{}}, indexes:[]}}},
    functions: [],
    hooks: [{name:"after", target:"fixture/ops:hook", kind:"mutation", before:false, after:true}],
});
export async function invoke_hook({result}, host) {
    await host.op("db.insert", {table:"rows", value:{}});
    return result;
}
"#;

#[derive(Default)]
struct Gate {
    attempts: AtomicUsize,
    entered: Notify,
    resume: Notify,
}

impl Gate {
    async fn pause_first(&self) {
        if self.attempts.fetch_add(1, Ordering::Relaxed) == 0 {
            self.entered.notify_one();
            self.resume.notified().await;
        }
    }
}

struct GatedEngine {
    engine: QuickJsEngine,
    gate: Arc<Gate>,
}

impl Engine for GatedEngine {
    async fn invoke(
        &mut self,
        bundle: &Bundle,
        export: &str,
        args: Json,
        mut ops: Arc<OpRegistry>,
    ) -> Result<Json, engine::Error> {
        if export == "invoke" {
            let gate = self.gate.clone();
            Arc::get_mut(&mut ops)
                .unwrap()
                .register_async("test.wait", move |_| {
                    let gate = gate.clone();
                    async move {
                        gate.pause_first().await;
                        Ok(Json::Null)
                    }
                })?;
        }
        self.engine.invoke(bundle, export, args, ops).await
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    gate: Arc<Gate>,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        write_bundle(
            dir.path(),
            json!({"id":"fixture","version":"1.0.0","permissions":["caller-grants:manage"]}),
            BODY,
        );
        write_bundle(
            dir.path(),
            json!({"id":"observer","version":"1.0.0","depends":{"fixture":"^1.0.0"}}),
            HOOK,
        );
        Self {
            dir,
            gate: Arc::default(),
        }
    }

    fn storage(&self) -> Storage {
        Storage::Disk(self.dir.path().join("store"))
    }

    fn plugins(&self) -> PathBuf {
        self.dir.path().join("plugins")
    }

    async fn start(&self, database: Database) -> Server {
        let gate = self.gate.clone();
        let pool = Pool::with_engine(PoolConfig::default(), move || {
            Ok(GatedEngine {
                engine: QuickJsEngine::new(Limits::default())?,
                gate: gate.clone(),
            })
        })
        .unwrap();
        let server = Server::load_plugins(database, Arc::new(pool), &self.plugins())
            .await
            .unwrap();
        server
            .runner
            .configure(Arc::new(Identities::local(None)), None, true)
            .unwrap();
        server
    }

    async fn revoke_while_waiting(
        &self,
        server: &Server,
        name: &str,
        args: Json,
        before_resume: impl Future<Output = ()>,
    ) -> Result<Json, CallError> {
        let loaded: Arc<Loaded> = server.current_plugins().await.unwrap();
        let artifact = &loaded.catalog.plugins["fixture"];
        let caller = CallNote::from(Some(AuthContext::local()));
        let grant = server
            .runner
            .caller_grant(
                artifact,
                &caller,
                "callerGrant.mint",
                &json!({"ttlMs":60_000}),
            )
            .unwrap();
        let digest = caller_grants::digest(grant.as_str().unwrap()).unwrap();
        let note = server
            .runner
            .resolve_caller_grant(artifact, &digest)
            .unwrap()
            .for_http(Arc::from("fixture"));
        let (reply, result) = oneshot::channel();
        assert!(
            server
                .commands
                .send(Command::RunFunction(NestedCall {
                    http_root: true,
                    public: false,
                    note,
                    generation: Some(loaded.clone()),
                    lifetime: None,
                    owner: Some("fixture".into()),
                    name: format!("fixture/{name}"),
                    args,
                    kind: FunctionKind::Mutation,
                    contract: None,
                    reply,
                }))
                .await
                .is_ok()
        );

        timeout(Duration::from_secs(5), self.gate.entered.notified())
            .await
            .unwrap();
        assert_eq!(
            server
                .runner
                .caller_grant(
                    artifact,
                    &caller,
                    "callerGrant.revoke",
                    &json!({"grant":grant}),
                )
                .unwrap(),
            true,
        );
        before_resume.await;
        self.gate.resume.notify_one();
        timeout(Duration::from_secs(5), result)
            .await
            .unwrap()
            .unwrap()
    }
}

fn write_bundle(root: &Path, plugin: Json, code: &str) {
    let path = root.join("plugins").join(plugin["id"].as_str().unwrap());
    std::fs::create_dir_all(&path).unwrap();
    let mut hashes = json!({});
    for (name, content) in [("server.js", code), ("server.js.map", "{}"), ("api.ts", "")] {
        std::fs::write(path.join(name), content).unwrap();
        hashes[name] = format!("{:x}", Sha256::digest(content)).into();
    }
    std::fs::write(
        path.join("manifest.json"),
        json!({
            "formatVersion":1, "plugin":plugin,
            "entries":{"server":{"code":"server.js","map":"server.js.map","api":"api.ts"}},
            "hashes":hashes
        })
        .to_string(),
    )
    .unwrap();
}

fn table(owner: &str, name: &str) -> Table {
    DataSpace::plugin(owner)
        .unwrap()
        .table(&Table::new(name).unwrap())
        .unwrap()
}

async fn assert_no_stage_writes(server: Server, fixture: &Fixture) {
    server.close().await.unwrap();
    let mut database = Database::open(fixture.storage()).await.unwrap();
    let mut read = database.read_only().await.unwrap();
    for (owner, name) in [
        ("fixture", "rows"),
        ("fixture", "watched"),
        ("observer", "rows"),
    ] {
        assert!(
            read.query(&table(owner, name))
                .collect()
                .await
                .unwrap()
                .is_empty()
        );
    }
    read.rollback().await.unwrap();
    database.close().await.unwrap();
}

async fn assert_stage_refused(name: &str) {
    let fixture = Fixture::new();
    let server = fixture
        .start(Database::open(fixture.storage()).await.unwrap())
        .await;
    let loaded = server.current_plugins().await.unwrap();
    assert!(loaded.hooks.contains_key("fixture/ops:hook"));
    assert!(loaded.triggers.contains_key(&table("fixture", "watched")));
    let result = fixture
        .revoke_while_waiting(&server, name, json!({}), async {})
        .await;
    assert_no_stage_writes(server, &fixture).await;
    let error = result.unwrap_err();
    assert!(
        format!("{error:?}").contains("Invalid caller grant"),
        "{error:?}"
    );
}

#[tokio::test]
async fn revoked_grant_refuses_pending_mutation_hook_and_rolls_back() {
    assert_stage_refused("ops:hook").await;
}

#[tokio::test]
async fn revoked_grant_refuses_pending_mutation_trigger_and_rolls_back() {
    assert_stage_refused("ops:trigger").await;
}

#[tokio::test]
async fn revoked_grant_refuses_conflict_retry() {
    let fixture = Fixture::new();
    let server = fixture
        .start(Database::open(fixture.storage()).await.unwrap())
        .await;
    server.close().await.unwrap();
    let database = Database::open(fixture.storage()).await.unwrap();
    let mut seed = database.begin().await.unwrap();
    let id = seed
        .insert(
            &table("fixture", "rows"),
            json_object(&json!({"value":0})).unwrap(),
        )
        .await
        .unwrap();
    seed.commit().await.unwrap();
    let mut winner: Transaction = database.begin().await.unwrap();
    winner
        .patch(&id, json_object(&json!({"value":10})).unwrap())
        .await
        .unwrap();

    let server = fixture.start(database).await;
    let presented = DataSpace::plugin("fixture")
        .unwrap()
        .present_id(&id)
        .unwrap();
    let result = fixture
        .revoke_while_waiting(&server, "ops:retry", json!({"id":presented}), async {
            winner.commit().await.unwrap();
        })
        .await;
    server.close().await.unwrap();

    assert_eq!(fixture.gate.attempts.load(Ordering::Relaxed), 1);
    assert_eq!(result, Err("Invalid caller grant".into()));
    let mut database = Database::open(fixture.storage()).await.unwrap();
    let mut read = database.read_only().await.unwrap();
    let row = DataSpace::plugin("fixture")
        .unwrap()
        .document(read.get(&id).await.unwrap().unwrap())
        .unwrap();
    assert_eq!(row["value"], 10);
    read.rollback().await.unwrap();
    database.close().await.unwrap();
}
