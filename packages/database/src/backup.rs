//! Logical backup journal for a workspace volume. A private key per transaction
//! records affected IDs, not customer data. A read snapshot resolves those IDs
//! to final images, so a hot row needs one upload per flush. Acknowledging a
//! batch cannot delete newer writes: each commit has a new random key.
use crate::{
    Database, DatabaseState, Document, Error, Id, Table, Transaction, Value, json_object,
    transaction::RemoteWrite,
    types::{check_fields, normalize},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Weak},
};
use surrealdb_datastore::Transaction as StorageTransaction;
use surrealdb_idx::catalog::{Record, providers::TableProvider};
use surrealdb_kvs::{Key, KeyRange, TransactionType, key::AnyRange};

// Outside Surreal's catalog, record and index prefixes. Never exposed to JS.
const PREFIX: &[u8] = b"tokamaq:backup:pending:";
struct Pending;
impl AnyRange for Pending {
    fn into_key_range(self) -> KeyRange<'static> {
        (PREFIX..b"tokamaq:backup:pending;".as_slice()).into()
    }
}

pub(crate) async fn record(
    tx: &StorageTransaction,
    writes: &BTreeMap<String, RemoteWrite>,
) -> Result<()> {
    let key = [PREFIX, uuid::Uuid::new_v4().as_bytes()].concat();
    tx.set(
        Key::from(key),
        serde_json::to_vec(&writes.keys().collect::<Vec<_>>())?,
    )
    .await
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Images(pub BTreeMap<String, Option<Json>>);

pub struct Batch {
    pub images: Images,
    keys: Vec<Vec<u8>>,
}

#[derive(Clone)]
pub struct Reader(Weak<DatabaseState>);

impl Database {
    /// Binding is deliberately outside plugin tables. Opening the wrong disk
    /// or silently recreating a missing database must fail before serving.
    pub async fn check_volume(&self, workspace: &str, fresh: bool) -> Result<()> {
        let storage = &self.state()?.storage;
        ensure!(storage.journal, "expected a journaled volume");
        let key = Key::from(b"tokamaq:backup:workspace".as_slice());
        let tx = storage
            .factory
            .transaction(TransactionType::Write, storage.sequences.clone())
            .await?;
        if fresh {
            tx.put(key, workspace.as_bytes().to_vec()).await?;
            tx.commit().await?;
        } else {
            let actual = tx.get(key, None).await?;
            tx.cancel().await?;
            ensure!(
                actual.as_deref() == Some(workspace.as_bytes()),
                "unexpected workspace volume"
            );
        }
        Ok(())
    }

    pub fn backup_reader(&self) -> Option<Reader> {
        let state = self.state().ok()?;
        state.storage.journal.then(|| Reader(Arc::downgrade(state)))
    }

    /// Take a consistent logical snapshot for export. Indexes are rebuilt at
    /// plugin initialization; the backup contains the host's records as well.
    pub async fn export_images(&self) -> Result<Images> {
        Ok(read(self.state()?.clone(), true).await?.images)
    }

    /// Only for a fresh, exclusively owned store before the service starts.
    /// The caller merges snapshot + deltas first and stages on a new path.
    pub async fn restore_images(&mut self, images: Images) -> Result<()> {
        ensure!(
            !self.has_transactions(),
            "restore requires exclusive access"
        );
        let storage = &self.state()?.storage;
        ensure!(storage.journal, "restore requires a journaled destination");
        let tx = storage
            .factory
            .transaction(TransactionType::Write, storage.sequences.clone())
            .await?;
        let restored = async {
            ensure!(
                tx.all_tb_each(storage.ns, storage.db).await?.is_empty(),
                "refusing to overwrite an existing store"
            );
            for (key, value) in images.0 {
                let Some(mut value) = value else {
                    continue;
                };
                let id = key.parse::<Id>()?;
                let row = value.as_object_mut().context("invalid backup record")?;
                ensure!(
                    row.remove("_id").as_ref().and_then(Json::as_str) == Some(key.as_str()),
                    "backup record identity mismatch"
                );
                let creation_time = row
                    .remove("_creationTime")
                    .as_ref()
                    .and_then(Json::as_i64)
                    .context("invalid creation time")?;
                let raw = json_object(&value)?;
                check_fields(&raw)?;
                let Value::Object(fields) = normalize(Value::Object(raw), 0)? else {
                    anyhow::bail!("invalid backup fields")
                };
                let record = Document {
                    id,
                    creation_time,
                    fields,
                };
                let rid = record.id.record();
                tx.get_or_add_tb(None, "tokamaq", "tokamaq", &rid.table, None)
                    .await?;
                tx.put_record(
                    storage.ns,
                    storage.db,
                    &rid.table,
                    &rid.key,
                    Arc::new(Record::new(record.stored())),
                )
                .await?;
            }
            anyhow::Ok(())
        }
        .await;
        if let Err(error) = restored {
            tx.cancel().await?;
            return Err(error);
        }
        tx.commit().await
    }
}

impl Reader {
    pub async fn read(&self, full: bool) -> Result<Batch> {
        read(self.0.upgrade().ok_or(Error::Closed)?, full).await
    }

    /// The broker must confirm its new manifest before this is called.
    pub async fn acknowledge(&self, batch: Batch) -> Result<()> {
        if batch.keys.is_empty() {
            return Ok(());
        }
        let state = self.0.upgrade().ok_or(Error::Closed)?;
        let core = &state.storage;
        for chunk in batch.keys.chunks(512) {
            let tx = core
                .factory
                .transaction(TransactionType::Write, core.sequences.clone())
                .await?;
            if let Err(error) = tx
                .delm(chunk.iter().map(|k| Key::from(k.as_slice())).collect())
                .await
            {
                tx.cancel().await?;
                return Err(error);
            }
            tx.commit().await?;
        }
        Ok(())
    }
}

async fn read(state: Arc<DatabaseState>, full: bool) -> Result<Batch> {
    let core = &state.storage;
    let inner = core
        .factory
        .transaction(TransactionType::Read, core.sequences.clone())
        .await?;
    let mut tx = Transaction::new(inner, state.clone(), true, core.epochs(), None);
    let result = async {
        let journal = tx.inner.scan_raw(Pending, u32::MAX, 0, None).await?;
        let mut images = Images::default();
        if full {
            for table in tx.inner.all_tb_each(core.ns, core.db).await?.iter() {
                for doc in tx.scan_table(&Table::new(table.name.as_str())?).await? {
                    images.0.insert(doc.id.to_string(), Some(doc.into_json()));
                }
            }
        } else {
            let mut ids = BTreeSet::new();
            for (_, entries) in &journal {
                ids.extend(serde_json::from_slice::<Vec<String>>(entries)?);
            }
            for key in ids {
                let doc = tx.get(&key.parse()?).await?;
                images.0.insert(key, doc.map(Document::into_json));
            }
        }
        anyhow::Ok(Batch {
            images,
            keys: journal.into_iter().map(|(key, _)| key).collect(),
        })
    }
    .await;
    tx.rollback().await?;
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Object, Storage};
    use serde_json::json;

    #[tokio::test]
    async fn journal_survives_restart_and_replays_commits_without_losing_newer_writes() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        let source = Storage::Journaled(temp.path().join("source"));
        let mut db = Database::open(source.clone()).await?;
        let table = Table::new("tasks")?;
        let reader = db.backup_reader().unwrap();
        let mut tx = db.begin().await?;
        tx.insert(&table, Object::new()).await?;
        tx.rollback().await?;
        assert!(reader.read(false).await?.images.0.is_empty());
        let mut tx = db.begin().await?;
        let id = tx
            .insert(&table, json_object(&json!({"title":"before"}))?)
            .await?;
        let deleted = tx.insert(&table, Object::new()).await?;
        tx.commit().await?;
        let mut base = reader.read(true).await?;
        assert_eq!(base.images.0.len(), 2);
        let mut tx = db.begin().await?;
        tx.patch(&id, json_object(&json!({"title":"after"}))?)
            .await?;
        tx.delete(&deleted).await?;
        tx.commit().await?;
        let mut combined = std::mem::take(&mut base.images);
        reader.acknowledge(base).await?;
        db.close().await?;
        let mut db = Database::open(source).await?;
        let reader = db.backup_reader().unwrap();
        let mut delta = reader.read(false).await?;
        assert_eq!(delta.images.0.len(), 2);
        assert!(delta.images.0[&deleted.to_string()].is_none());
        combined.0.append(&mut delta.images.0);
        reader.acknowledge(delta).await?;
        assert!(reader.read(false).await?.images.0.is_empty());
        let expected = db.export_images().await?;
        db.close().await?;
        let mut restored = Database::open(Storage::Journaled(temp.path().join("dest"))).await?;
        restored.restore_images(combined).await?;
        assert_eq!(expected, restored.export_images().await?);
        assert!(restored.restore_images(Images::default()).await.is_err());
        assert_eq!(
            expected.0[&id.to_string()].as_ref().unwrap()["title"],
            "after"
        );
        restored.close().await?;
        Ok(())
    }
}
