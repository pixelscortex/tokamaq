use serde_json::json;
use tokamaq_db::{
    Database, LiveQuery, ReadSet, Refresh, Storage, Table, drain_changes, json_object,
};

async fn visible(db: &Database, table: &Table) -> (ReadSet, usize) {
    let mut tx = db.read_only().await.unwrap();
    let mut reads = ReadSet::new();
    reads.filter(table.clone(), vec![("thread".into(), json!("A"))]);
    let rows = tx.query(table).eq("thread", "A").collect().await.unwrap();
    tx.commit().await.unwrap();
    (reads, rows.len())
}

async fn exercise(storage: Storage) {
    let mut db = Database::open(storage.clone()).await.unwrap();
    let table = Table::new("items").unwrap();
    let mut changes = db.subscribe();
    let mut live = LiveQuery::<usize, &str>::new();
    let fields = |thread| json_object(&json!({"thread":thread})).unwrap();

    // A real write races initial registration. The initially empty snapshot
    // must not reach the consumer, even though no IDs were observed.
    let (reads, count) = visible(&db, &table).await;
    assert_eq!(count, 0);
    let mut tx = db.begin().await.unwrap();
    let id = tx.insert(&table, fields("A")).await.unwrap();
    tx.commit().await.unwrap();
    live.install(reads, Ok(count));
    drain_changes(&mut changes, |change| live.invalidate(change));
    assert_eq!(live.finish(), Refresh::Retry);

    let (reads, count) = visible(&db, &table).await;
    live.install(reads, Ok(count));
    drain_changes(&mut changes, |change| live.invalidate(change));
    assert_eq!(live.finish(), Refresh::Changed(Ok(1)));
    let mut tx = db.begin().await.unwrap();
    tx.delete(&id).await.unwrap();
    tx.rollback().await.unwrap();
    let mut tx = db.begin().await.unwrap();
    tx.insert(&table, fields("C")).await.unwrap();
    tx.commit().await.unwrap();
    drain_changes(&mut changes, |change| live.invalidate(change));
    assert!(!live.needs_refresh());

    // A matching commit with an unchanged count must still update dependencies
    // without waking the consumer.
    let mut tx = db.begin().await.unwrap();
    tx.patch(&id, json_object(&json!({"title":"updated"})).unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    drain_changes(&mut changes, |change| live.invalidate(change));
    assert!(live.needs_refresh());
    let (reads, count) = visible(&db, &table).await;
    live.install(reads, Ok(count));
    assert_eq!(live.finish(), Refresh::Unchanged);

    for (thread, expected) in [(Some("B"), 0), (Some("A"), 1), (None, 0)] {
        let mut tx = db.begin().await.unwrap();
        if let Some(thread) = thread {
            tx.patch(&id, fields(thread)).await.unwrap();
        } else {
            tx.delete(&id).await.unwrap();
        }
        tx.commit().await.unwrap();
        drain_changes(&mut changes, |change| live.invalidate(change));
        assert!(live.needs_refresh());
        let (reads, count) = visible(&db, &table).await;
        live.install(reads, Ok(count));
        assert_eq!(live.finish(), Refresh::Changed(Ok(expected)));
    }

    db.close().await.unwrap();
    if matches!(storage, Storage::Disk(_)) {
        let mut reopened = Database::open(storage).await.unwrap();
        let mut tx = reopened.read_only().await.unwrap();
        assert!(tx.get(&id).await.unwrap().is_none());
        assert_eq!(
            tx.query(&table)
                .eq("thread", "C")
                .collect()
                .await
                .unwrap()
                .len(),
            1
        );
        tx.commit().await.unwrap();
        reopened.close().await.unwrap();
    }
}

#[tokio::test]
async fn embedded_memory_and_disk_deliver_only_current_results() {
    exercise(Storage::Memory).await;
    let directory = tempfile::tempdir().unwrap();
    exercise(Storage::Disk(directory.path().join("store"))).await;
}

#[test]
fn incomplete_reads_and_lag_never_hide_commits() {
    let (sender, mut changes) = tokio::sync::broadcast::channel(1);
    let change = tokamaq_db::ChangeEvent {
        tables: vec![Table::new("items").unwrap()],
        records: None,
    };
    let mut live = LiveQuery::<usize, &str>::new();
    live.install(
        ReadSet::new(),
        Err("query failed before observing dependencies"),
    );
    live.invalidate(Some(&change));
    assert_eq!(live.finish(), Refresh::Retry);
    sender.send(change.clone()).unwrap();
    sender.send(change).unwrap();
    live.install(ReadSet::new(), Ok(0));
    drain_changes(&mut changes, |change| live.invalidate(change));
    assert_eq!(live.finish(), Refresh::Retry);
}
