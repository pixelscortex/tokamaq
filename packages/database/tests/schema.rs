use serde_json::{Value, json};
use tokamaq_db::{
    DataSpace, Database, Error, Storage, Table, json_object,
    schema::{Schema, Store},
};

fn space() -> DataSpace {
    DataSpace::plugin("tasks").unwrap()
}
fn table(name: &str) -> Table {
    space().table(&Table::new(name).unwrap()).unwrap()
}
fn row(json: Value) -> tokamaq_db::Object {
    json_object(&json).unwrap()
}

fn sample() -> Value {
    json!({"version":2,"tables":{
        "tasks":{"placement":"server","description":{"kind":"object","fields":{
            "title":{"kind":"string"},"done":{"kind":"boolean"},
            "created":{"kind":"string","format":"datetime"},
            "label":{"kind":"optional","inner":{"kind":"string"}},
            "json":{"kind":"optional","inner":{"kind":"any"}}
        }}},
        "comments":{"placement":"server","description":{"kind":"object","fields":{
            "task":{"kind":"ref","table":"tasks"}
        }}},
        "checkouts":{"placement":"runner","description":{"kind":"object","fields":{
            "task":{"kind":"id","table":"tasks"}
        }}}
    }})
}

fn task() -> Value {
    json!({"title":"do not echo this","done":false,"created":"2026-12-15T00:00:00.123Z","json":{"misc":[1,true,null]}})
}

async fn install(
    db: &Database,
    version: &str,
    descriptor: &Value,
    store: Store,
) -> Result<(), String> {
    let mut tx = db.begin().await.unwrap();
    let schema = Schema::parse(descriptor).unwrap();
    match schema.install(&mut tx, &space(), store, version).await {
        Ok(()) => tx.commit().await.map_err(|e| e.to_string()),
        Err(e) => {
            assert!(matches!(tx.commit().await, Err(Error::FailedTransaction)));
            Err(e.to_string())
        }
    }
}

#[tokio::test]
async fn reject_bad_writes_and_never_publish_or_commit_partial_changes() {
    let db = Database::open(Storage::Memory).await.unwrap();
    install(&db, "one", &sample(), Store::Server).await.unwrap();
    let mut changes = db.subscribe();
    let mut tx = db.begin().await.unwrap();
    let id = tx.insert(&table("tasks"), row(task())).await.unwrap();
    tx.commit().await.unwrap();
    changes.try_recv().unwrap();
    for invalid in [
        json!({"done":null}),
        json!({"label":null}),
        json!({"done":1}),
        json!({"typo":1}),
        json!({"created":"yesterday"}),
    ] {
        let mut tx = db.begin().await.unwrap();
        tx.patch(&id, row(json!({"done":true}))).await.unwrap();
        assert!(tx.patch(&id, row(invalid)).await.is_err());
        assert!(matches!(tx.commit().await, Err(Error::FailedTransaction)));
        assert!(changes.try_recv().is_err());
    }
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.replace(&id, row(json!({"title":"missing"})))
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.insert(&table("tasks"), row(json!({"title":"no defaults"})))
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = db.read_only().await.unwrap();
    let saved = tx.get(&id).await.unwrap().unwrap().into_json();
    assert_eq!(saved["done"], false);
    assert!(saved.get("label").is_none());
    assert_eq!(saved["json"], task()["json"]);
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn typed_references_prevent_cascade_and_ids_need_no_target() {
    let db = Database::open(Storage::Memory).await.unwrap();
    install(&db, "one", &sample(), Store::Server).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    let task = tx.insert(&table("tasks"), row(task())).await.unwrap();
    let link = tx
        .insert(
            &table("comments"),
            row(json!({"task":space().present_id(&task).unwrap()})),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut tx = db.begin().await.unwrap();
    assert!(tx.delete(&task).await.is_err());
    assert!(tx.commit().await.is_err());
    let mut tx = db.begin().await.unwrap();
    assert!(tx.get(&task).await.unwrap().is_some() && tx.get(&link).await.unwrap().is_some());
    tx.delete(&link).await.unwrap();
    tx.delete(&task).await.unwrap();
    tx.commit().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.insert(
            &table("comments"),
            row(json!({"task":"tasks/tasks:missing"}))
        )
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.insert(
            &table("checkouts"),
            row(json!({"task":"tasks/tasks:absent"}))
        )
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    let runner = Database::open(Storage::Memory).await.unwrap();
    install(&runner, "one", &sample(), Store::Runner)
        .await
        .unwrap();
    let mut tx = runner.begin().await.unwrap();
    tx.insert(
        &table("checkouts"),
        row(json!({"task":"tasks/tasks:absent"})),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut tx = runner.begin().await.unwrap();
    assert!(
        tx.insert(
            &table("checkouts"),
            row(json!({"task":"tasks/comments:bad"}))
        )
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = runner.read_only().await.unwrap();
    assert!(tx.query(&table("tasks")).collect().await.is_err());
    tx.rollback().await.unwrap();

    let mut schema = sample();
    schema["tables"]["checkouts"]["description"]["fields"]["task"]["kind"] = json!("ref");
    assert!(Schema::parse(&schema).is_err());
}

#[tokio::test]
async fn disk_upgrade_checks_first_install_rejects_bad_rows_and_preserves_index_and_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let path = || Storage::Disk(dir.path().join("store"));
    let mut db = Database::open(path()).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    let id = tx.insert(&table("tasks"), row(task())).await.unwrap();
    tx.commit().await.unwrap();
    db.close().await.unwrap();
    let mut db = Database::open(path()).await.unwrap();
    let mut bad = sample();
    bad["tables"]["tasks"]["description"]["fields"]["done"] = json!({"kind":"string"});
    let error = install(&db, "bad", &bad, Store::Server).await.unwrap_err();
    assert!(
        error.contains("tasks.done") && error.contains(id.key()) && !error.contains("do not echo"),
        "{error}"
    );

    let mut current = sample();
    install(&db, "one", &current, Store::Server).await.unwrap();
    current["tables"]["tasks"]["description"]["fields"]["more"] =
        json!({"kind":"optional","inner":{"kind":"number"}});
    current["tables"]["other"] =
        json!({"placement":"server","description":{"kind":"object","fields":{}}});
    install(&db, "two", &current, Store::Server).await.unwrap();
    current["tables"]["tasks"]["indexes"] =
        json!([{"name":"by_done","fields":["done"],"unique":false}]);
    install(&db, "three", &current, Store::Server)
        .await
        .unwrap();

    exercise_rejected_upgrades(&db, &current).await;
    db.close().await.unwrap();

    let mut db = Database::open(path()).await.unwrap();
    let schemas = DataSpace::plugin("tokamaq.host")
        .unwrap()
        .table(&Table::new("schemas").unwrap())
        .unwrap();
    let mut tx = db.read_only().await.unwrap();
    assert_eq!(
        tx.query(&schemas)
            .first()
            .await
            .unwrap()
            .unwrap()
            .into_json()["build"],
        "three"
    );
    tx.commit().await.unwrap();
    install(&db, "three", &current, Store::Server)
        .await
        .unwrap();
    let mut tx = db.read_only().await.unwrap();
    let found = tx
        .query(&table("tasks"))
        .with_index("by_done")
        .eq("done", false)
        .first()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.id, id);
    tx.commit().await.unwrap();
    db.close().await.unwrap();
}

#[tokio::test]
async fn publication_is_opt_in_and_the_shared_copy_is_read_only() {
    let mut schema = sample();
    schema["tables"]["checkouts"]["description"]["fields"]["path"] =
        json!({"kind":"optional","inner":{"kind":"string"}});
    schema["tables"]["checkouts"]["sync"] = json!({"mode":"one-way","writer":"single-runner","destination":"server",
        "visibleFields":["task"],"allowAppend":true,"allowUpdate":true,"allowDelete":false});
    let runner = Database::open(Storage::Memory).await.unwrap();
    install(&runner, "one", &schema, Store::Runner)
        .await
        .unwrap();
    let mut tx = runner.begin().await.unwrap();
    let doc = tx
        .insert_document(
            &table("checkouts"),
            row(json!({"task":"tasks/tasks:t","path":"/private"})),
        )
        .await
        .unwrap();
    let projection = tx.published_record(&doc).unwrap();
    assert!(!projection.fields.contains_key("path"));
    tx.commit().await.unwrap();
    let mut tx = runner.begin().await.unwrap();
    assert!(tx.delete(&doc.id).await.is_err());
    tx.rollback().await.unwrap();

    let db = Database::open(Storage::Memory).await.unwrap();
    install(&db, "one", &schema, Store::Server).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.insert_keyed(&doc.id, projection.fields.clone())
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    tx.allow_publication();
    assert!(tx.insert_keyed(&doc.id, doc.fields).await.is_err());
    tx.rollback().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    tx.allow_publication();
    tx.insert_keyed(&doc.id, projection.fields).await.unwrap();
    tx.commit().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    assert!(
        tx.patch(&doc.id, row(json!({"task":"tasks/tasks:t2"})))
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn broken_reference_on_later_upgrade_page_keeps_old_build() {
    let db = Database::open(Storage::Memory).await.unwrap();
    let mut existing = sample();
    existing["tables"]["comments"]["description"]["fields"]["task"]["kind"] = json!("id");
    install(&db, "initial", &existing, Store::Server)
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    let id = tx.insert(&table("tasks"), row(task())).await.unwrap();
    let target = space().present_id(&id).unwrap();
    for i in 0..65 {
        let link = tokamaq_db::Id::new(table("comments"), format!("link{i:03}")).unwrap();
        let value = if i == 64 {
            "tasks/tasks:unknown"
        } else {
            target.as_str()
        };
        tx.insert_keyed(&link, row(json!({"task":value})))
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    let error = install(&db, "ref-required", &sample(), Store::Server)
        .await
        .unwrap_err();
    assert!(
        error.contains("comments:link064") && error.contains("task: referenced row"),
        "{error}"
    );
    let mut tx = db.begin().await.unwrap();
    tx.delete(&id).await.unwrap();
    assert_eq!(tx.count_table(&table("comments")).await.unwrap(), 65);
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn incompatible_index_backfill_rolls_back_without_value_disclosure() {
    let db = Database::open(Storage::Memory).await.unwrap();
    install(&db, "initial", &sample(), Store::Server)
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    for _ in 0..2 {
        tx.insert(&table("tasks"), row(task())).await.unwrap();
    }
    tx.commit().await.unwrap();
    let mut unique = sample();
    unique["tables"]["tasks"]["indexes"] =
        json!([{"name":"by_title","fields":["title"],"unique":true}]);
    let error = install(&db, "unique", &unique, Store::Server)
        .await
        .unwrap_err();
    assert!(
        error.contains("tasks.by_title") && !error.contains("do not echo"),
        "{error}"
    );
    let mut tx = db.begin().await.unwrap();
    tx.insert(&table("tasks"), row(task())).await.unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn an_explicit_mixed_schema_preserves_legacy_fields_and_fences_downgrades() {
    let db = Database::open(Storage::Memory).await.unwrap();
    let mut schema = sample();
    schema["tables"]["old"] =
        json!({"placement":"server","legacy":true,"description":{"kind":"object","fields":{}}});
    install(&db, "first", &schema, Store::Server).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    tx.insert(&table("old"), row(json!({"v1":true})))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    schema["tables"]["tasks"]["legacy"] = json!(true);
    assert!(
        install(&db, "downgraded", &schema, Store::Server)
            .await
            .unwrap_err()
            .contains("revert")
    );
    assert!(
        install(&db, "old", &json!({"tables":{}}), Store::Server)
            .await
            .unwrap_err()
            .contains("migration")
    );
}

async fn exercise_rejected_upgrades(db: &Database, current: &Value) {
    let mut next = current.clone();
    next["tables"]["tasks"]["indexes"] = json!([]);
    let mut tx = db.begin().await.unwrap();
    Schema::parse(&next)
        .unwrap()
        .install(&mut tx, &space(), Store::Server, "interrupted")
        .await
        .unwrap();
    tx.rollback().await.unwrap();

    let mut missing = next.clone();
    missing["tables"]["tasks"]["description"]["fields"]["required"] = json!({"kind":"string"});
    assert!(
        install(db, "missing", &missing, Store::Server)
            .await
            .unwrap_err()
            .contains("required")
    );
    next["tables"]["tasks"]["placement"] = json!("runner");
    next["tables"]["comments"]["placement"] = json!("runner");
    assert!(
        install(db, "move", &next, Store::Server)
            .await
            .unwrap_err()
            .contains("owner")
    );
    let mut renamed = current.clone();
    let old = renamed["tables"]
        .as_object_mut()
        .unwrap()
        .remove("tasks")
        .unwrap();
    renamed["tables"]["renamed"] = old;
    renamed["tables"]["comments"]["description"]["fields"]["task"]["table"] = json!("renamed");
    assert!(
        install(db, "rename", &renamed, Store::Server)
            .await
            .unwrap_err()
            .contains("populated")
    );
}

#[test]
fn standalone_tables_cannot_alias_reserved_plugin_or_host_names() {
    let standalone = DataSpace::default();
    let host = DataSpace::plugin("tokamaq.host").unwrap();
    let schemas = Table::new("schemas").unwrap();
    let metadata = host.table(&schemas).unwrap();
    assert!(standalone.table(&metadata).is_err());
    assert!(
        standalone
            .id(&format!("{}:standalone", metadata.as_str()))
            .is_err()
    );
    assert!(standalone.table(&table("threads")).is_err());
    assert_eq!(standalone.table(&schemas).unwrap(), schemas);
}

#[test]
fn synced_tables_allow_private_refs_but_only_publish_ids() {
    let mut schema = sample();
    let tasks = &mut schema["tables"]["checkouts"];
    tasks["description"]["fields"]["parent"] =
        json!({"kind":"optional","inner":{"kind":"ref","table":"checkouts"}});
    tasks["sync"] = json!({
        "mode":"one-way","writer":"single-runner","destination":"server",
        "visibleFields":["task"],"allowAppend":true,"allowUpdate":true,"allowDelete":false
    });
    Schema::parse(&schema).unwrap();
    schema["tables"]["checkouts"]["sync"]["visibleFields"] = json!(["task", "parent"]);
    let error = Schema::parse(&schema).err().unwrap().to_string();
    assert!(
        error.contains("parent: publication cannot expose refs"),
        "{error}"
    );
}
