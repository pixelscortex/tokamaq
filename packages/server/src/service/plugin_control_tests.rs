use super::*;
use crate::{
    data::{Database, Storage},
    plugins::install::{Build, Change, Source},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};
use tokio::sync::Mutex;

struct Installation {
    home: tempfile::TempDir,
    plugins: PathBuf,
    edits: Arc<Mutex<()>>,
}

impl Installation {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let plugins = home.path().join("plugins");
        fs::create_dir(&plugins).unwrap();
        Self {
            home,
            plugins,
            edits: Arc::default(),
        }
    }

    async fn database(&self) -> Database {
        Database::open(Storage::Disk(self.home.path().join("db")))
            .await
            .unwrap()
    }

    async fn start(&self) -> Server {
        let pool = Arc::new(engine::Pool::new(engine::PoolConfig::default()).unwrap());
        Server::load_plugins(self.database().await, pool, &self.plugins)
            .await
            .unwrap()
    }

    fn artifact(&self, folder: &str, version: &str, permission: &str, index: &str) -> PathBuf {
        let folder = self.home.path().join(folder);
        fs::create_dir(&folder).unwrap();
        let descriptor = json!({
            "schema":{"tables":{"notes":{
                "description":{"kind":"object","fields":{"name":{"kind":"string"}}},
                "indexes":[{"name":index,"fields":["name"],"unique":false}]
            }}},
            "functions":[]
        });
        let backend = format!("export const describe = () => ({descriptor});");
        let files = [
            ("server.js", backend.as_str()),
            ("server.js.map", "{}"),
            ("api.ts", ""),
        ];
        let mut hashes = json!({});
        for (name, bytes) in files {
            fs::write(folder.join(name), bytes).unwrap();
            hashes[name] = format!("{:x}", Sha256::digest(bytes)).into();
        }
        let manifest = json!({
            "formatVersion":1,
            "plugin":{"id":"abc","version":version,"permissions":[permission]},
            "entries":{"server":{"code":"server.js","map":"server.js.map","api":"api.ts"}},
            "hashes":hashes
        });
        fs::write(folder.join("manifest.json"), manifest.to_string()).unwrap();
        folder
    }

    async fn load(&self, server: &Server, folder: PathBuf) -> Result<Json, Failure> {
        server
            .load_local_plugin(folder, self.edits.clone().lock_owned().await)
            .await
    }

    async fn release(&self, server: &Server) -> Source {
        let folder = self.artifact("release", "1.0.0", "net:release.example", "old_index");
        let stage = install::stage(&self.plugins).unwrap();
        for entry in fs::read_dir(folder).unwrap() {
            let entry = entry.unwrap();
            fs::copy(entry.path(), stage.path().join(entry.file_name())).unwrap();
        }
        let source = Source {
            repo: "example/plugins".into(),
            release: "v1.0.0".into(),
            sha256: "a".repeat(64),
            manifest_sha256: format!(
                "{:x}",
                Sha256::digest(fs::read(stage.path().join("manifest.json")).unwrap())
            ),
        };
        let build = Build {
            stage,
            source: source.clone(),
        };
        server
            .change_plugins(
                Change::Install(BTreeMap::from([("abc".into(), build)])),
                self.edits.clone().lock_owned().await,
            )
            .await
            .unwrap();
        source
    }
}

async fn has_index(install: &Installation, name: &str) -> bool {
    let mut database = install.database().await;
    let table = crate::data::DataSpace::plugin("abc")
        .unwrap()
        .table(&crate::data::Table::new("notes").unwrap())
        .unwrap();
    let mut tx = database.read_only().await.unwrap();
    let found = tx
        .query(&table)
        .with_index(name)
        .eq("name", "example".to_owned())
        .collect()
        .await
        .is_ok();
    tx.rollback().await.unwrap();
    database.close().await.unwrap();
    found
}

async fn assert_interrupted_swap_recovers(installed_release: bool) {
    let install = Installation::new();
    let server = install.start().await;
    let original = if installed_release {
        Some(install.release(&server).await)
    } else {
        None
    };
    let old = server.plugins().await.unwrap()["revision"].clone();
    let candidate = install.artifact(
        "candidate",
        "2.0.0",
        "net:candidate.example",
        "candidate_index",
    );
    let corrected = install.artifact(
        "corrected",
        "2.0.0",
        "net:corrected.example",
        "corrected_index",
    );

    let failpoint = install.home.path().join(".test-interrupt-local-swap");
    fs::write(&failpoint, "").unwrap();
    let error = install.load(&server, candidate).await.unwrap_err();
    assert!(
        error.reason.contains("after the database commit"),
        "{error}"
    );
    let target = install.plugins.join("abc");
    assert!(target.join("manifest.json").is_file());
    assert!(install.home.path().join(".plugin-swap.json").is_file());
    assert!(
        install::read_sources(Some(install.home.path()))
            .unwrap()
            .is_empty()
    );
    assert_eq!(server.plugins().await.unwrap()["revision"], old);
    fs::remove_file(failpoint).unwrap();
    server.close().await.unwrap();

    assert!(has_index(&install, "candidate_index").await);
    assert!(!has_index(&install, "old_index").await);

    let server = install.start().await;
    assert_eq!(server.plugins().await.unwrap()["revision"], old);
    assert_eq!(target.is_dir(), installed_release);
    let sources = install::read_sources(Some(install.home.path())).unwrap();
    assert!(sources.get("abc") == original.as_ref());
    assert!(!install.home.path().join(".plugin-swap.json").exists());
    assert_eq!(
        fs::read_dir(&install.plugins).unwrap().count(),
        usize::from(installed_release)
    );
    server.close().await.unwrap();

    assert!(!has_index(&install, "candidate_index").await);
    assert_eq!(has_index(&install, "old_index").await, installed_release);

    let server = install.start().await;
    install.load(&server, corrected).await.unwrap();
    server.close().await.unwrap();
}

#[tokio::test]
async fn crash_after_database_commit_undoes_first_local_install() {
    assert_interrupted_swap_recovers(false).await;
}

#[tokio::test]
async fn crash_after_database_commit_restores_release_source_and_grants() {
    assert_interrupted_swap_recovers(true).await;
}

#[tokio::test]
async fn a_release_install_and_removal_clear_the_plugins_problem() {
    let install = Installation::new();
    let server = install.start().await;
    server
        .report_plugin_build_problem("abc".into(), "build failed".into())
        .await
        .unwrap();
    install.release(&server).await;
    assert_eq!(server.plugins().await.unwrap()["problems"], json!({}));

    server
        .report_plugin_build_problem("abc".into(), "build failed again".into())
        .await
        .unwrap();
    server
        .change_plugins(
            Change::Remove(BTreeSet::from(["abc".into()])),
            install.edits.clone().lock_owned().await,
        )
        .await
        .unwrap();
    assert_eq!(server.plugins().await.unwrap()["problems"], json!({}));
    server.close().await.unwrap();
}
