use super::*;
use crate::{
    Object, Value,
    types::{check_fields, normalize},
};
use std::{
    borrow::Cow,
    collections::VecDeque,
    time::{SystemTime, UNIX_EPOCH},
};
use surrealdb_datastore::key::schema::{RecordKey, RecordPrefix};
use surrealdb_idx::{
    catalog::{Record, providers::*},
    val::{TableName, Value as StoredValue},
};
use surrealdb_kvs::{
    Direction,
    key::{KVKeyDecode, Resumable},
};

impl Transaction {
    /// Cancelling a read leaves the transaction usable: reads stage no writes.
    /// A returned read error still poisons the transaction.
    pub async fn get(&mut self, id: &Id) -> Result<Option<Document>> {
        let result = async {
            self.ready(false)?;
            self.check_table(id.table())?;

            let core = &self.state.storage;

            let rid = id.record();

            let record = self
                .inner
                .get_record(core.ns, core.db, &rid.table, &rid.key, None)
                .await?;

            if record.data == StoredValue::None {
                return Ok(None);
            }

            Ok(Some(Document::decode(record.data.clone())?))
        }
        .await;
        self.finish(result)
    }

    /// Scan keys in storage ID order, then decode through get_record so the
    /// catalog's record envelope and canonical identity remain authoritative.
    pub(crate) async fn scan_table(&self, table: &Table) -> Result<Vec<Document>> {
        self.scan_page(table, None, u32::MAX)
            .await
            .map(|page| page.0)
    }

    /// Schema validation pages through records by exclusive storage key rather
    /// than loading an entire table into memory while the catalog is locked.
    pub(crate) async fn scan_page(
        &self,
        table: &Table,
        after: Option<&[u8]>,
        limit: u32,
    ) -> Result<(Vec<Document>, Option<Vec<u8>>)> {
        let core = &self.state.storage;
        let table = TableName::from(table.as_str());
        let mut range = RecordPrefix {
            ns: core.ns,
            db: core.db,
            tb: Cow::Borrowed(&table),
        }
        .range()?;
        if let Some(key) = after {
            range = range.resume_after(key, Direction::Forward);
        }
        let keys = self.inner.keys_raw(range, limit, 0, None).await?;
        let mut rows = Vec::with_capacity(keys.len());
        for key in &keys {
            let key = RecordKey::decode_key(key)?;
            let record = self
                .inner
                .get_record(core.ns, core.db, &table, &key.id, None)
                .await?;
            rows.push(Document::decode(record.data.clone())?);
        }
        let next = if keys.len() == limit as usize {
            keys.last().cloned()
        } else {
            None
        };
        Ok((rows, next))
    }

    /// Count keys in a physical table without decoding record payloads.
    pub async fn count_table(&self, table: &Table) -> Result<usize> {
        self.ready(false)?;
        self.check_table(table)?;
        let core = &self.state.storage;
        let table = TableName::from(table.as_str());
        let range = RecordPrefix {
            ns: core.ns,
            db: core.db,
            tb: Cow::Borrowed(&table),
        }
        .range()?;
        Ok(self.inner.keys_raw(range, u32::MAX, 0, None).await?.len())
    }

    /// Mutations that error or are dropped after polling poison the transaction.
    /// Only rollback is then allowed; commit discards all staged writes.
    pub async fn insert(&mut self, table: &Table, value: Object) -> Result<Id> {
        self.insert_document(table, value).await.map(|row| row.id)
    }

    pub async fn insert_document(&mut self, table: &Table, value: Object) -> Result<Document> {
        self.create(table, None, value).await
    }

    /// Kernel metadata uses deterministic keys for direct lookup. This is not a
    /// JavaScript capability; keyed insertion rejects duplicates and poisons the
    /// transaction rather than silently replacing existing data.
    pub async fn insert_keyed(&mut self, id: &Id, value: Object) -> Result<Id> {
        self.create(id.table(), Some(id), value)
            .await
            .map(|row| row.id)
    }

    async fn create(&mut self, table: &Table, id: Option<&Id>, value: Object) -> Result<Document> {
        let mutation = Mutation::new(self);

        let tx = &mut *mutation.tx;

        let result = async {
            tx.ready(true)?;
            check_fields(&value)?;

            let Value::Object(fields) = normalize(Value::Object(value), 0)? else {
                unreachable!()
            };

            let millis = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| Error::Invalid("clock is before the Unix epoch"))?
                .as_millis();

            let millis =
                i64::try_from(millis).map_err(|_| Error::Invalid("clock is out of range"))?;

            let id = match id {
                Some(id) => id.clone(),
                None => Id::new(table.clone(), uuid::Uuid::new_v4().simple().to_string())?,
            };
            tx.catalog(false)?;
            tx.guard_write(table, false, false)?;

            let rid = id.record();

            let row = Document {
                id,
                creation_time: millis,
                fields,
            };

            Box::pin(tx.validate_references(None, &row)).await?;

            let core = &tx.state.storage;
            tx.inner
                .get_or_add_tb(None, "tokamaq", "tokamaq", &rid.table, None)
                .await?;
            tx.indexes(None, Some(&row)).await?;
            tx.inner
                .put_record(
                    core.ns,
                    core.db,
                    &rid.table,
                    &rid.key,
                    Arc::new(Record::new(row.stored())),
                )
                .await?;
            tx.written.insert(table.clone());
            tx.pending_remote
                .insert(row.id.to_string(), RemoteWrite::Upsert(row.clone()));
            tx.record(None, Some(&row));

            Ok(row)
        }
        .await;
        mutation.finish(result)
    }

    pub async fn patch(&mut self, id: &Id, value: Object) -> Result<()> {
        self.update(id, value, false).await.map(drop)
    }

    pub async fn replace(&mut self, id: &Id, value: Object) -> Result<()> {
        self.update(id, value, true).await.map(drop)
    }

    pub async fn update(
        &mut self,
        id: &Id,
        value: Object,
        replace: bool,
    ) -> Result<Option<(Document, Document)>> {
        let mutation = Mutation::new(self);

        let tx = &mut *mutation.tx;

        let result = async {
            tx.ready(true)?;
            check_fields(&value)?;

            let old = tx.get(id).await?.ok_or(Error::MissingRecord)?;

            let mut fields = if replace {
                Object::new()
            } else {
                old.fields.clone()
            };

            for (key, value) in value {
                fields.insert(key, value);
            }

            let Value::Object(fields) = normalize(Value::Object(fields), 0)? else {
                unreachable!()
            };

            tx.guard_write(id.table(), false, true)?;
            if fields == old.fields {
                return Ok(None);
            }
            tx.catalog(false)?;

            let persisted = Document {
                id: id.clone(),
                creation_time: old.creation_time,
                fields,
            };

            Box::pin(tx.validate_references(Some(&old), &persisted)).await?;

            let rid = id.record();

            let core = &tx.state.storage;
            tx.indexes(Some(&old), Some(&persisted)).await?;
            tx.inner
                .set_record(
                    core.ns,
                    core.db,
                    &rid.table,
                    &rid.key,
                    Arc::new(Record::new(persisted.stored())),
                )
                .await?;
            tx.written.insert(id.table().clone());
            tx.pending_remote.insert(
                persisted.id.to_string(),
                RemoteWrite::Upsert(persisted.clone()),
            );
            tx.record(Some(&old), Some(&persisted));

            Ok(Some((old, persisted)))
        }
        .await;
        mutation.finish(result)
    }

    /// Deleting an absent record is a no-op and must not report its table.
    pub async fn delete(&mut self, id: &Id) -> Result<()> {
        Box::pin(self.delete_documents(id)).await.map(drop)
    }

    pub async fn delete_documents(&mut self, id: &Id) -> Result<Vec<Document>> {
        let mutation = Mutation::new(self);
        let tx = &mut *mutation.tx;

        let result = async {
            tx.ready(true)?;

            let mut deleted = Vec::new();
            let mut pending = VecDeque::from([id.clone()]);
            while let Some(id) = pending.pop_front() {
                if let Some(old) = Box::pin(tx.delete_record(&id)).await? {
                    pending.extend(Box::pin(tx.referring_rows(&id)).await?);
                    deleted.push(old);
                }
            }

            Ok(deleted)
        }
        .await;
        mutation.finish(result)
    }

    async fn delete_record(&mut self, id: &Id) -> Result<Option<Document>> {
        let Some(old) = self.get(id).await? else {
            return Ok(None);
        };

        self.catalog(false)?;
        self.guard_write(id.table(), true, false)?;
        let rid = id.record();
        let core = &self.state.storage;
        self.indexes(Some(&old), None).await?;
        self.inner
            .del_record(core.ns, core.db, &rid.table, &rid.key)
            .await?;

        self.written.insert(id.table().clone());
        self.pending_remote
            .insert(id.to_string(), RemoteWrite::Delete);
        self.record(Some(&old), None);

        Ok(Some(old))
    }
}
