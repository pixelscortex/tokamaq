use super::*;
use crate::data::{self, DataSpace, Database, Document, Id, Table, Transaction, json_object};
use serde::de::DeserializeOwned;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio_util::sync::CancellationToken;

const BY_PLUGIN: &str = "by_plugin";
const BY_PATH: &str = "by_path";
const BY_TOKEN: &str = "by_token";
pub(super) const START_WINDOW_MS: u64 = 60 * 60 * 1000;
pub(super) const RESUME_WINDOW_MS: u64 = 24 * START_WINDOW_MS;

pub(crate) struct Records {
    files: Table,
    uploads: Table,
    // Only one request may write each part at a time.
    active: HashMap<String, Weak<ActiveUpload>>,
}

pub(crate) enum Claim {
    Acquired(UploadLease),
    Busy(UploadRecord),
}

/// The table handles can enter plugin calls without sharing HTTP leases.
#[derive(Clone)]
pub(crate) struct RecordTables {
    pub files: Table,
    uploads: Table,
}

pub(crate) struct UploadLease {
    pub record: UploadRecord,
    pub active: Arc<ActiveUpload>,
}

pub(crate) struct ActiveUpload {
    pub cancelled: CancellationToken,
    settled: CancellationToken,
}

impl Drop for UploadLease {
    fn drop(&mut self) {
        self.active.settled.cancel();
    }
}

#[derive(Default)]
pub(crate) struct Removed {
    files: Vec<String>,
    uploads: Vec<String>,
    settling: Vec<CancellationToken>,
}

impl Removed {
    pub fn upload_count(&self) -> usize {
        self.uploads.len()
    }

    pub fn files(files: Vec<String>) -> Self {
        Self {
            files,
            ..Self::default()
        }
    }

    pub async fn unlink(self, folder: &Folder) -> io::Result<()> {
        for settled in self.settling {
            settled.cancelled().await;
        }
        let mut result = Ok(());
        if let Some(broker) = folder.broker() {
            if !self.files.is_empty()
                && let Err(error) = broker.delete_files(&self.files).await
            {
                eprintln!("Could not remove brokered storage files: {error}");
                result = Err(error);
            }
            for path in self.uploads.iter().map(|id| folder.part(id)) {
                if let Err(error) = unlink(&path).await {
                    eprintln!("Could not remove upload part {}: {error}", path.display());
                    result = Err(error);
                }
            }
            return result;
        }
        for path in self
            .files
            .iter()
            .map(|id| folder.blob(id))
            .chain(self.uploads.iter().map(|id| folder.part(id)))
        {
            if let Err(error) = unlink(&path).await {
                eprintln!("Could not remove storage file {}: {error}", path.display());
                result = Err(error);
            }
        }
        result
    }
}

impl Records {
    /// A server loaded without a plugin catalog has no plugin that can store
    /// files, so it skips the index definitions. They need the catalog to
    /// itself, and such a server may be loaded while writes are still open.
    pub async fn initialize(db: &Database, has_catalog: bool) -> Result<Self> {
        let host = DataSpace::plugin("tokamaq.host")?;
        let files = host.table(&Table::new("storage_files")?)?;
        let uploads = host.table(&Table::new("storage_uploads")?)?;
        if !has_catalog {
            return Ok(Self {
                files,
                uploads,
                active: HashMap::new(),
            });
        }
        let mut tx = db.begin().await?;
        let result = async {
            tx.define_index(&files, BY_PLUGIN, &["plugin"], false)
                .await?;
            tx.define_index(&files, BY_PATH, &["plugin", "path"], true)
                .await?;
            tx.define_index(&uploads, BY_PLUGIN, &["plugin"], false)
                .await?;
            tx.define_index(&uploads, BY_TOKEN, &["tokenHash"], true)
                .await?;
            Ok(())
        }
        .await;
        write(tx, result).await?;
        Ok(Self {
            files,
            uploads,
            active: HashMap::new(),
        })
    }

    pub fn tables(&self) -> RecordTables {
        RecordTables {
            files: self.files.clone(),
            uploads: self.uploads.clone(),
        }
    }

    pub async fn open(&self, db: &Database, rules: OpenUpload) -> Result<UploadLink> {
        let mut tx = db.begin().await?;
        let result = self.tables().open(&mut tx, rules).await;
        write(tx, result).await
    }

    pub async fn begin_store(
        &mut self,
        db: &Database,
        rules: OpenUpload,
        length: u64,
        declared_type: Option<String>,
    ) -> Result<UploadLease> {
        let mut record = UploadRecord::new(rules, &random_id()?)?;
        record.started = true;
        record.length = Some(length);
        record.declared_type = declared_type;
        let mut tx = db.begin().await?;
        let result = self.tables().insert_upload(&mut tx, &record).await;
        write(tx, result).await?;
        Ok(self.lease(record))
    }

    pub async fn abort_store(&self, db: &Database, id: &str) -> Result<()> {
        let key = Id::new(self.uploads.clone(), id)?;
        let mut tx = db.begin().await?;
        let result = async {
            if tx.get(&key).await?.is_some() {
                tx.delete(&key).await?;
            }
            Ok(())
        }
        .await;
        write(tx, result).await
    }

    pub async fn upload(&self, db: &Database, token: &str) -> Result<UploadRecord> {
        if !valid_id(token) {
            return Err(Error::UploadNotFound);
        }
        let mut tx = db.read_only().await?;
        let rows = tx
            .query(&self.uploads)
            .with_index(BY_TOKEN)
            .eq("tokenHash", token_hash(token))
            .limit(1)
            .collect()
            .await;
        tx.rollback().await?;
        rows?
            .into_iter()
            .next()
            .map(decode)
            .transpose()?
            .ok_or(Error::UploadNotFound)
    }

    pub async fn claim(&mut self, db: &Database, token: &str) -> Result<Claim> {
        let record = self.upload(db, token).await?;
        if self
            .active
            .get(&record.id)
            .and_then(Weak::upgrade)
            .is_some()
        {
            return Ok(Claim::Busy(record));
        }
        Ok(Claim::Acquired(self.lease(record)))
    }

    fn lease(&mut self, record: UploadRecord) -> UploadLease {
        self.active.retain(|_, lease| lease.strong_count() != 0);
        let active = Arc::new(ActiveUpload {
            cancelled: CancellationToken::new(),
            settled: CancellationToken::new(),
        });
        self.active
            .insert(record.id.clone(), Arc::downgrade(&active));
        UploadLease { record, active }
    }

    pub async fn finish(&self, db: &Database, upload_id: &str, file: FileRecord) -> Result<()> {
        let upload = Id::new(self.uploads.clone(), upload_id)?;
        let file_id = Id::new(self.files.clone(), &file.id)?;
        let fields = encode(&file)?;
        let mut tx = db.begin().await?;
        let result = async {
            if tx.get(&upload).await?.is_none() {
                return Err(Error::Gone);
            }
            match tx.insert_keyed(&file_id, fields).await {
                Err(data::Error::UniqueViolation { index }) if index == BY_PATH => {
                    return Err(Error::PathTaken);
                }
                result => {
                    result?;
                }
            }
            tx.delete(&upload).await?;
            Ok(())
        }
        .await;
        write(tx, result).await
    }

    pub async fn progress(&self, db: &Database, record: UploadRecord) -> Result<()> {
        let upload = Id::new(self.uploads.clone(), &record.id)?;
        let mut tx = db.begin().await?;
        let result = async {
            if tx.get(&upload).await?.is_none() {
                return Err(Error::Gone);
            }
            tx.replace(&upload, encode(&record)?).await?;
            Ok(())
        }
        .await;
        write(tx, result).await
    }

    pub async fn uploads(&self, db: &Database) -> Result<Vec<UploadRecord>> {
        let mut tx = db.read_only().await?;
        let rows = tx.query(&self.uploads).collect().await;
        tx.rollback().await?;
        rows?.into_iter().map(decode).collect()
    }

    pub async fn remove_uploads(&mut self, db: &Database) -> Result<Removed> {
        let mut tx = db.begin().await?;
        let result = async {
            let mut removed = Removed::default();
            for row in tx.query(&self.uploads).collect().await? {
                tx.delete(&row.id).await?;
                removed.uploads.push(row.id.key().to_owned());
            }
            Ok(removed)
        }
        .await;
        let mut removed = write(tx, result).await?;
        self.cancel_uploads(&mut removed);
        Ok(removed)
    }

    pub async fn file(&self, db: &Database, id: &str) -> Result<Option<FileRecord>> {
        let tables = self.tables();
        let Some(key) = tables.file_key(id)? else {
            return Ok(None);
        };
        let mut tx = db.read_only().await?;
        let result = tables.file(&mut tx, &key).await;
        tx.rollback().await?;
        result
    }

    pub async fn by_path(
        &self,
        db: &Database,
        plugin: &str,
        path: &str,
    ) -> Result<Option<FileRecord>> {
        let mut tx = db.read_only().await?;
        let result = self.tables().by_path(&mut tx, plugin, path).await;
        tx.rollback().await?;
        result
    }

    pub async fn list(
        &self,
        db: &Database,
        plugin: &str,
        prefix: Option<&str>,
    ) -> Result<Vec<FileRecord>> {
        let mut tx = db.read_only().await?;
        let result = self.tables().list(&mut tx, plugin, prefix).await;
        tx.rollback().await?;
        result
    }

    pub async fn delete(&self, db: &Database, id: String) -> Result<Removed> {
        let tables = self.tables();
        let Some(key) = tables.file_key(&id)? else {
            return Ok(Removed::default());
        };
        let mut tx = db.begin().await?;
        let result = tables.delete(&mut tx, &key, None).await;
        let deleted = write(tx, result).await?;
        Ok(Removed::files(deleted.then_some(id).into_iter().collect()))
    }

    pub async fn remove_plugins(&mut self, db: &Database, plugins: &[String]) -> Result<Removed> {
        let mut removed = Removed::default();
        if plugins.is_empty() {
            return Ok(removed);
        }
        let mut tx = db.begin().await?;
        let result = async {
            for plugin in plugins {
                removed
                    .files
                    .extend(remove_owner(&mut tx, &self.files, plugin).await?);
                removed
                    .uploads
                    .extend(remove_owner(&mut tx, &self.uploads, plugin).await?);
            }
            Ok(())
        }
        .await;
        write(tx, result).await?;
        self.cancel_uploads(&mut removed);
        Ok(removed)
    }

    fn cancel_uploads(&mut self, removed: &mut Removed) {
        for id in &removed.uploads {
            if let Some(lease) = self.active.remove(id).and_then(|lease| lease.upgrade()) {
                lease.cancelled.cancel();
                removed.settling.push(lease.settled.clone());
            }
        }
    }
}

impl RecordTables {
    pub async fn open(&self, tx: &mut Transaction, rules: OpenUpload) -> Result<UploadLink> {
        let token = random_id()?;
        let record = UploadRecord::new(rules, &token)?;
        self.insert_upload(tx, &record).await?;
        Ok(UploadLink {
            url: format!("/storage/uploads/{token}"),
            file_id: record.id,
        })
    }

    async fn insert_upload(&self, tx: &mut Transaction, record: &UploadRecord) -> Result<()> {
        let rules = &record.rules;
        if rules.max_size > i64::MAX as u64 {
            return Err(data::Error::Invalid("upload size limit is out of range").into());
        }
        if let Some(path) = &rules.path
            && self.by_path(tx, &rules.plugin, path).await?.is_some()
        {
            return Err(Error::PathTaken);
        }
        let key = Id::new(self.uploads.clone(), &record.id)?;
        tx.insert_keyed(&key, encode(record)?).await?;
        Ok(())
    }

    pub fn file_key(&self, id: &str) -> Result<Option<Id>> {
        valid_id(id)
            .then(|| Id::new(self.files.clone(), id).map_err(Into::into))
            .transpose()
    }

    pub async fn file(&self, tx: &mut Transaction, key: &Id) -> Result<Option<FileRecord>> {
        tx.get(key).await?.map(decode).transpose()
    }

    pub async fn by_path(
        &self,
        tx: &mut Transaction,
        plugin: &str,
        path: &str,
    ) -> Result<Option<FileRecord>> {
        tx.query(&self.files)
            .with_index(BY_PATH)
            .eq("plugin", plugin)
            .eq("path", path)
            .limit(1)
            .collect()
            .await?
            .into_iter()
            .next()
            .map(decode)
            .transpose()
    }

    pub async fn list(
        &self,
        tx: &mut Transaction,
        plugin: &str,
        prefix: Option<&str>,
    ) -> Result<Vec<FileRecord>> {
        let mut files = tx
            .query(&self.files)
            .with_index(BY_PLUGIN)
            .eq("plugin", plugin)
            .collect()
            .await?
            .into_iter()
            .map(decode)
            .collect::<Result<Vec<FileRecord>>>()?;
        if let Some(prefix) = prefix {
            files.retain(|file| {
                file.path
                    .as_ref()
                    .is_some_and(|path| path.starts_with(prefix))
            });
        }
        files.sort_unstable_by(|a, b| {
            a.path
                .is_none()
                .cmp(&b.path.is_none())
                .then_with(|| a.path.cmp(&b.path))
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(files)
    }

    pub async fn delete(
        &self,
        tx: &mut Transaction,
        key: &Id,
        plugin: Option<&str>,
    ) -> Result<bool> {
        let found = if let Some(plugin) = plugin {
            self.file(tx, key)
                .await?
                .is_some_and(|file| file.plugin == plugin)
        } else {
            tx.get(key).await?.is_some()
        };
        if found {
            tx.delete(key).await?;
        }
        Ok(found)
    }
}

async fn remove_owner(tx: &mut Transaction, table: &Table, plugin: &str) -> Result<Vec<String>> {
    let rows = tx
        .query(table)
        .with_index(BY_PLUGIN)
        .eq("plugin", plugin)
        .collect()
        .await?;
    let mut ids = Vec::with_capacity(rows.len());
    for row in rows {
        tx.delete(&row.id).await?;
        ids.push(row.id.key().to_owned());
    }
    Ok(ids)
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn encode(record: &impl Serialize) -> Result<data::Object> {
    Ok(json_object(&serde_json::to_value(record)?)?)
}

fn decode<T: DeserializeOwned>(row: Document) -> Result<T> {
    Ok(serde_json::from_value(row.into_json())?)
}

async fn write<T>(tx: Transaction, result: Result<T>) -> Result<T> {
    match result {
        Ok(value) => {
            tx.commit().await?;
            Ok(value)
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}
