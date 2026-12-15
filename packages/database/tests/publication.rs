use serde_json::json;
use tokamaq_db::{
    DataSpace, Database, Id, Storage, Table, json_object,
    publication::{Decision, Publication},
    schema::{Schema, Store},
};

fn space() -> DataSpace {
    DataSpace::plugin("reply").unwrap()
}
async fn open(storage: Storage, store: Store) -> Database {
    let db = Database::open(storage).await.unwrap();
    let schema = Schema::parse(&json!({"version":2,"tables":{
        "output":{"placement":"runner","sync":{"mode":"one-way","writer":"single-runner","destination":"server","visibleFields":["text"],"allowAppend":true,"allowUpdate":true,"allowDelete":false},
        "description":{"kind":"object","fields":{"text":{"kind":"string"},"local":{"kind":"optional","inner":{"kind":"string"}}}}}
    }})).unwrap();
    let mut tx = db.begin().await.unwrap();
    schema
        .install(&mut tx, &space(), store, "test")
        .await
        .unwrap();
    tx.commit().await.unwrap();
    db
}

async fn insert(db: &Database) -> Id {
    let mut tx = db.begin().await.unwrap();
    let id = tx
        .insert(
            &space().table(&Table::new("output").unwrap()).unwrap(),
            json_object(&json!({"text":"first","local":"/tmp/secret"})).unwrap(),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn next(db: &Database) -> Publication {
    let mut tx = db.read_only().await.unwrap();
    let item = tx.pending_publication().await.unwrap().unwrap();
    tx.rollback().await.unwrap();
    item
}

async fn confirm(db: &Database, item: &Publication, accepted: bool) {
    let mut tx = db.begin().await.unwrap();
    tx.confirm_publication(item, accepted).await.unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn queue_is_bound_to_the_original_device_and_build_until_drained() {
    let root = tempfile::tempdir().unwrap();
    let disk = Storage::Disk(root.path().join("store"));
    let mut db = open(disk.clone(), Store::Runner).await;
    let mut tx = db.begin().await.unwrap();
    tx.bind_publication_owner("mac", "old").await.unwrap();
    tx.commit().await.unwrap();
    let id = insert(&db).await;
    db.close().await.unwrap();
    let db = open(disk, Store::Runner).await;
    let mut tx = db.begin().await.unwrap();
    assert!(tx.bind_publication_owner("mac", "new").await.is_err());
    assert!(tx.bind_publication_owner("linux", "old").await.is_err());
    tx.bind_publication_owner("mac", "old").await.unwrap();
    let writer = space().present_id(&id).unwrap();
    assert!(!tx.publication_rejected(&space(), &writer).await.unwrap());
    tx.commit().await.unwrap();
    confirm(&db, &next(&db).await, false).await;
    let mut tx = db.begin().await.unwrap();
    tx.bind_publication_owner("mac", "new").await.unwrap();
    assert!(tx.bind_publication_owner("linux", "new").await.is_err());
    assert!(tx.publication_rejected(&space(), &writer).await.unwrap());
    let other = DataSpace::plugin("other").unwrap();
    assert!(tx.publication_rejected(&other, &writer).await.is_err());
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn commit_survives_restart_and_lost_ack_does_not_repeat_the_receiver() {
    let root = tempfile::tempdir().unwrap();
    let disk = Storage::Disk(root.path().join("writer"));
    let workspace = Storage::Disk(root.path().join("workspace"));
    let mut writer = open(disk.clone(), Store::Runner).await;
    let mut reader = open(workspace.clone(), Store::Server).await;
    let id = insert(&writer).await;
    let mut tx = writer.begin().await.unwrap();
    tx.patch(&id, json_object(&json!({"text":"second"})).unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    writer.close().await.unwrap();
    let writer = open(disk, Store::Runner).await;
    let first = next(&writer).await;
    assert!(!first.record.to_string().contains("secret"));
    let mut tx = reader.begin().await.unwrap();
    let Decision::Apply(args) = first
        .prepare(&mut tx, &space(), "alice", "mac")
        .await
        .unwrap()
    else {
        panic!("not staged")
    };
    assert_eq!(args["record"]["text"], "first");
    assert_eq!(args["record"]["_id"], space().present_id(&id).unwrap());
    // Simulate a rejected plugin hook, then a second delivery.
    tx.rollback().await.unwrap();
    let mut tx = reader.begin().await.unwrap();
    assert!(tx.get(&id).await.unwrap().is_none());
    assert!(matches!(
        first
            .prepare(&mut tx, &space(), "alice", "mac")
            .await
            .unwrap(),
        Decision::Apply(_)
    ));
    tx.commit().await.unwrap();
    reader.close().await.unwrap();
    let reader = open(workspace, Store::Server).await;
    let mut tx = reader.begin().await.unwrap();
    assert!(matches!(
        first
            .prepare(&mut tx, &space(), "alice", "mac")
            .await
            .unwrap(),
        Decision::Duplicate
    ));
    let mut altered = first.clone();
    altered.record["text"] = json!("forged");
    assert!(matches!(
        altered
            .prepare(&mut tx, &space(), "alice", "mac")
            .await
            .unwrap(),
        Decision::Rejected
    ));
    tx.rollback().await.unwrap();
    confirm(&writer, &first, true).await;
    confirm(&writer, &first, true).await;
    let second = next(&writer).await;
    assert_eq!(second.version, 2);
    verify_writer_fence(&reader, &second).await;
    confirm(&writer, &second, true).await;
    let mut tx = writer.read_only().await.unwrap();
    let status = tx.publication_status().await.unwrap();
    assert_eq!((status.head, status.pending, status.bytes), (2, 0, 0));
    tx.rollback().await.unwrap();
}

async fn verify_writer_fence(reader: &Database, second: &Publication) {
    let mut tx = reader.begin().await.unwrap();
    for (user, device) in [("bob", "mac"), ("alice", "other")] {
        assert!(matches!(
            second
                .prepare(&mut tx, &space(), user, device)
                .await
                .unwrap(),
            Decision::Rejected
        ));
    }
    let mut gap = second.clone();
    gap.version += 1;
    assert!(matches!(
        gap.prepare(&mut tx, &space(), "alice", "mac")
            .await
            .unwrap(),
        Decision::Gap(2)
    ));
    let Decision::Apply(args) = second
        .prepare(&mut tx, &space(), "alice", "mac")
        .await
        .unwrap()
    else {
        panic!("not accepted")
    };
    assert_eq!(args["previous"]["text"], "first");
    assert_eq!(args["record"]["text"], "second");
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn failed_commit_and_rejected_writer_do_not_damage_other_attempts() {
    let writer = open(Storage::Memory, Store::Runner).await;
    let id = insert(&writer).await;
    let first = next(&writer).await;
    let mut tx = writer.begin().await.unwrap();
    tx.patch(
        &id,
        json_object(&json!({"text":"x".repeat(512*1024)})).unwrap(),
    )
    .await
    .unwrap();
    assert!(tx.commit().await.is_err());
    let mut tx = writer.read_only().await.unwrap();
    assert_eq!(tx.publication_status().await.unwrap().pending, 1);
    assert_eq!(
        tx.get(&id).await.unwrap().unwrap().into_json()["text"],
        "first"
    );
    tx.rollback().await.unwrap();
    let other = insert(&writer).await;
    confirm(&writer, &first, false).await;
    let mut tx = writer.begin().await.unwrap();
    assert_eq!(tx.publication_status().await.unwrap().rejected, 1);
    tx.patch(&id, json_object(&json!({"text":"retry"})).unwrap())
        .await
        .unwrap();
    assert!(tx.commit().await.is_err());
    let next = next(&writer).await;
    assert_eq!(next.record["_id"], other.to_string());
}

#[tokio::test]
async fn refusal_is_local_to_one_action_even_when_later_updates_are_already_queued() {
    use tokamaq_db::publication::within_action;
    let writer = open(Storage::Memory, Store::Runner).await;
    let first = within_action("A".into(), insert(&writer)).await;
    within_action("B".into(), insert(&writer)).await;
    within_action("A".into(), async {
        let mut tx = writer.begin().await.unwrap();
        tx.patch(&first, json_object(&json!({"text":"later"})).unwrap())
            .await
            .unwrap();
        tx.commit().await.unwrap();
    })
    .await;
    let mut tx = writer.begin().await.unwrap();
    let batch = tx.publication_batch().await.unwrap();
    assert_eq!(batch.len(), 2);
    tx.confirm_publication(&batch[0], false).await.unwrap();
    tx.confirm_publication(&batch[1], true).await.unwrap();
    tx.commit().await.unwrap();
    let mut tx = writer.read_only().await.unwrap();
    let a = tx.publication_status_for("A").await.unwrap();
    let b = tx.publication_status_for("B").await.unwrap();
    assert_eq!(
        (a.rejected, b.rejected, b.pending, b.bytes, b.head),
        (1, 0, 0, 0, 3)
    );
    assert!(tx.publication_batch().await.unwrap().is_empty());
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn backup_recovery_replays_the_missing_prefix_across_another_restart() {
    let root = tempfile::tempdir().unwrap();
    let disk = Storage::Disk(root.path().join("store"));
    let mut db = open(disk.clone(), Store::Runner).await;
    let id = insert(&db).await;
    let first = next(&db).await;
    confirm(&db, &first, true).await;
    for text in ["second", "third"] {
        let mut tx = db.begin().await.unwrap();
        tx.patch(&id, json_object(&json!({"text":text})).unwrap())
            .await
            .unwrap();
        tx.commit().await.unwrap();
        if text == "second" {
            confirm(&db, &next(&db).await, true).await;
        }
    }
    let third = next(&db).await;
    let mut tx = db.begin().await.unwrap();
    tx.replay_publication(&third, 1).await.unwrap();
    tx.commit().await.unwrap();
    db.close().await.unwrap();
    let db = open(disk, Store::Runner).await;
    let server = open(Storage::Memory, Store::Server).await;
    for version in 1..=3 {
        let mut tx = db.read_only().await.unwrap();
        let batch = tx.publication_batch().await.unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].version, version);
        assert_eq!(tx.publication_status().await.unwrap().pending, 1);
        tx.rollback().await.unwrap();
        let mut remote = server.begin().await.unwrap();
        assert!(matches!(
            batch[0]
                .prepare(&mut remote, &space(), "u", "mac")
                .await
                .unwrap(),
            Decision::Apply(_)
        ));
        remote.commit().await.unwrap();
        confirm(&db, &batch[0], true).await;
        confirm(&db, &batch[0], true).await;
    }
    let mut tx = db.read_only().await.unwrap();
    assert!(tx.publication_batch().await.unwrap().is_empty());
    assert_eq!(tx.publication_status().await.unwrap().head, 3);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn unavailable_history_fences_only_that_writer() {
    let db = open(Storage::Memory, Store::Runner).await;
    let id = insert(&db).await;
    confirm(&db, &next(&db).await, true).await;
    // A build transition retires the previous build's acknowledged journal.
    let mut tx = db.begin().await.unwrap();
    tx.bind_publication_owner("mac", "new").await.unwrap();
    tx.patch(&id, json_object(&json!({"text":"two"})).unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let other = insert(&db).await;
    let mut tx = db.begin().await.unwrap();
    let second = tx.pending_publication().await.unwrap().unwrap();
    tx.replay_publication(&second, 1).await.unwrap();
    tx.commit().await.unwrap();
    assert_eq!(next(&db).await.record["_id"], other.to_string());
    let mut tx = db.read_only().await.unwrap();
    assert_eq!(tx.publication_status().await.unwrap().rejected, 1);
    tx.rollback().await.unwrap();
}
