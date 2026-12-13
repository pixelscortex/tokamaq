//! Host-owned file storage. The coordinator owns metadata; HTTP moves bytes.
mod broker;
pub(crate) use broker::StorageBroker;
pub(crate) mod http;
mod records;
mod uploads;
pub(crate) use uploads::{declared_type, inspect, publish};

pub(crate) use records::{Claim, RecordTables, Records, Removed, UploadLease};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("a file already exists at that path")]
    PathTaken,
    #[error("the upload is gone")]
    Gone,
    #[error("the upload was not found")]
    UploadNotFound,
    #[error("could not access storage metadata: {0}")]
    Database(#[from] crate::data::Error),
    #[error("invalid storage record: {0}")]
    Record(#[from] serde_json::Error),
    #[error("storage I/O: {0}")]
    Io(#[from] io::Error),
    #[error(transparent)]
    Service(#[from] crate::Error),
}

/// Rules resolved for a plugin's file field before opening the upload.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUpload {
    pub plugin: String,
    pub field: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub max_size: u64,
    pub accept: Vec<String>,
}

/// The path contains a bearer token; only its hash is stored by the server.
pub struct UploadLink {
    pub url: String,
    pub(crate) file_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord {
    pub id: String,
    pub plugin: String,
    pub field: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub content_type: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadRecord {
    pub id: String,
    #[serde(flatten)]
    pub rules: OpenUpload,
    pub received: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
    pub created_at: u64,
    #[serde(default)]
    pub started: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_type: Option<String>,
    pub state: UploadState,
    pub token_hash: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum UploadState {
    Open,
    Failed,
}

pub(crate) struct Folder {
    root: PathBuf,
    _temp: Option<tempfile::TempDir>,
    broker: Option<broker::StorageBroker>,
}

impl Folder {
    pub async fn open(directory: Option<&Path>) -> io::Result<Self> {
        let (root, temp) = if let Some(directory) = directory {
            (directory.join("storage"), None)
        } else {
            let temp = tokio::task::spawn_blocking(tempfile::tempdir).await??;
            (temp.path().to_owned(), Some(temp))
        };
        tokio::fs::create_dir_all(root.join("files")).await?;
        tokio::fs::create_dir_all(root.join("uploads")).await?;
        let broker = broker::StorageBroker::from_env()?;
        Ok(Self {
            root,
            _temp: temp,
            broker,
        })
    }

    pub(crate) fn broker(&self) -> Option<&broker::StorageBroker> {
        self.broker.as_ref()
    }

    pub fn part(&self, id: &str) -> PathBuf {
        self.root.join("uploads").join(format!("{id}.part"))
    }

    pub fn blob(&self, id: &str) -> PathBuf {
        self.root.join("files").join(format!("{id}.blob"))
    }
}

pub(crate) async fn unlink(path: &Path) -> io::Result<()> {
    match tokio::fs::remove_file(path).await {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(crate) fn random_id() -> io::Result<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn token_hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token))
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl UploadRecord {
    fn new(rules: OpenUpload, token: &str) -> Result<Self> {
        Ok(Self {
            id: random_id()?,
            rules,
            received: 0,
            length: None,
            created_at: now(),
            started: false,
            declared_type: None,
            state: UploadState::Open,
            token_hash: token_hash(token),
        })
    }

    fn has_started(&self) -> bool {
        // Older upload records already track length and received bytes.
        self.started || self.length.is_some() || self.received != 0
    }
}

async fn part_size(path: &Path) -> io::Result<u64> {
    match tokio::fs::metadata(path).await {
        Ok(meta) => Ok(meta.len()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(error) => Err(error),
    }
}

/// An unfinished upload as shown by the operator command. No token data leaves storage.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub plugin: String,
    pub field: String,
    pub path: Option<String>,
    pub received: u64,
    pub length: Option<u64>,
    pub opened_at: u64,
    pub state: String,
}

pub(crate) async fn describe_uploads(
    folder: &Folder,
    records: Vec<UploadRecord>,
) -> Result<Vec<UploadStatus>> {
    let mut uploads = Vec::with_capacity(records.len());
    for record in records {
        uploads.push(UploadStatus {
            received: part_size(&folder.part(&record.id)).await?,
            plugin: record.rules.plugin,
            field: record.rules.field,
            path: record.rules.path,
            length: record.length,
            opened_at: record.created_at,
            state: match record.state {
                UploadState::Open => "open",
                UploadState::Failed => "failed",
            }
            .into(),
        });
    }
    Ok(uploads)
}

/// Run maintenance under the disk database's exclusive ownership, without
/// starting plugins or a listener.
pub async fn offline_uploads(path: std::path::PathBuf, remove: bool) -> Result<serde_json::Value> {
    use crate::data::{Database, Storage};
    if !tokio::fs::try_exists(&path).await? {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("No database at {}", path.display()),
        )
        .into());
    }
    let mut db = Database::open(Storage::Disk(path)).await?;
    let result = async {
        let mut records = Records::initialize(&db, true).await?;
        let folder = Folder::open(db.directory()).await?;
        if remove {
            let removed = records.remove_uploads(&db).await?;
            let count = removed.upload_count();
            removed.unlink(&folder).await?;
            Ok(serde_json::json!({ "removed": count }))
        } else {
            Ok(serde_json::to_value(
                describe_uploads(&folder, records.uploads(&db).await?).await?,
            )?)
        }
    }
    .await;
    db.close().await?;
    result
}

pub(crate) fn upload_rules(
    descriptor: &serde_json::Value,
    owner: &str,
    field: &str,
    path: Option<String>,
    name: Option<String>,
) -> Result<OpenUpload> {
    let rules = crate::schema::file_rules(&descriptor["schema"][owner], field)?;
    Ok(OpenUpload {
        plugin: owner.to_owned(),
        field: field.to_owned(),
        path,
        name,
        max_size: rules.max_size,
        accept: rules.accept,
    })
}

pub(crate) fn present(file: FileRecord) -> serde_json::Value {
    serde_json::json!({
        "id": file.id, "size": file.size, "type": file.content_type, "name": file.name,
        "path": file.path, "sha256": file.sha256, "field": file.field, "createdAt": file.created_at,
    })
}

pub(crate) fn download_link(origin: Option<&str>, file: &FileRecord) -> String {
    let origin = origin.unwrap_or_default();
    format!("{origin}/storage/files/{}", file.id)
}
