//! Dedicated Fly Volume durability. Only enabled on explicitly provisioned
//! workspace Machines. A single broker compare-and-swap publishes the database
//! and the matching host archive; an interrupted PUT is never a recovery point.
mod broker;
mod host;
mod import;
#[cfg(all(test, unix))]
mod tests;
pub use import::stage_earth;

use crate::data::{
    Database, Storage,
    backup::{Images, Reader},
};
use anyhow::{Context, Result, ensure};
use broker::Broker;
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_CLEAR: u64 = 192 * 1024 * 1024;
const MAX_DELTAS: usize = 128;
const MARKER: &str = ".tokamaq-volume.json";

#[derive(Serialize, Deserialize, Clone)]
struct Head {
    version: u32,
    workspace: String,
    generation: String,
    previous: Option<String>,
    snapshot: String,
    deltas: Vec<String>,
    host: String,
}

#[derive(Serialize, Deserialize)]
struct Marker {
    workspace: String,
    generation: Option<String>,
    pending: Option<String>,
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn compress(images: &Images) -> Result<Vec<u8>> {
    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    serde_json::to_writer(&mut gz, images)?;
    let bytes = gz.finish()?;
    // A compact but highly repetitive payload must not exceed the same limit
    // enforced on restore.
    let clear = std::io::copy(
        &mut GzDecoder::new(&bytes[..]).take(MAX_CLEAR + 1),
        &mut std::io::sink(),
    )?;
    ensure!(clear <= MAX_CLEAR, "backup exceeds cleartext limit");
    Ok(bytes)
}

fn expand(bytes: &[u8]) -> Result<Images> {
    let mut raw = Vec::new();
    GzDecoder::new(bytes)
        .take(MAX_CLEAR + 1)
        .read_to_end(&mut raw)?;
    ensure!(
        raw.len() as u64 <= MAX_CLEAR,
        "backup exceeds cleartext limit"
    );
    Ok(serde_json::from_slice(&raw)?)
}

pub struct Volume {
    root: PathBuf,
    workspace: String,
    broker: Broker,
    head: Option<Head>,
    uncertain: Option<String>,
    stamp: Option<host::Stamp>,
    _lock: fs::File,
}

impl Volume {
    /// Called only after binding the socket, but before accepting requests.
    pub async fn prepare(
        data: &Path,
        plugins: Option<&Path>,
        hosted: bool,
    ) -> Result<Option<Self>> {
        let Some(id) = std::env::var_os("TOKAMAQ_VOLUME_WORKSPACE_ID") else {
            return Ok(None);
        };
        let workspace = id
            .into_string()
            .map_err(|_| anyhow::anyhow!("invalid workspace ID"))?;
        ensure!(
            hosted
                && workspace.len() == 12
                && workspace.bytes().all(|b| b.is_ascii_hexdigit())
                && data == Path::new("/data/store")
                && plugins == Some(Path::new("/data/plugins"))
                && std::env::var_os("SURREAL_URL").is_none(),
            "volume workspaces require an isolated local store and plugin root"
        );
        let broker = Broker::new(
            std::env::var("TOKAMAQ_STORAGE_BROKER_URL")?,
            std::env::var("TOKAMAQ_STORAGE_BROKER_TOKEN")?,
        )?;
        Ok(Some(
            Self::open(PathBuf::from("/data"), workspace, broker).await?,
        ))
    }

    async fn open(root: PathBuf, workspace: String, broker: Broker) -> Result<Self> {
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join(".workspace.lock"))?;
        lock.try_lock()
            .context("another workspace process owns the volume")?;
        let state = broker.state().await?;
        ensure!(
            state.workspace == workspace,
            "wrong backup token for workspace"
        );
        if let Some(head) = &state.head {
            ensure!(
                head.version == 1 && head.workspace == workspace && head.deltas.len() <= MAX_DELTAS,
                "invalid workspace backup"
            );
        }
        let volume = Self {
            root,
            workspace,
            broker,
            head: state.head,
            uncertain: None,
            stamp: None,
            _lock: lock,
        };
        let marker = volume.root.join(MARKER);
        if marker.try_exists()? {
            let last: Marker = serde_json::from_slice(&fs::read(marker)?)?;
            let generation = volume.head.as_ref().map(|h| h.generation.clone());
            ensure!(
                last.workspace == volume.workspace
                    && (last.generation == generation
                        || (generation.is_some() && last.pending == generation)),
                "volume and recovery point diverged"
            );
            ensure!(
                generation.is_some() || state.initialize,
                "workspace backup is missing"
            );
            let path = volume.root.join("store");
            ensure!(
                path.is_dir() && volume.root.join("plugins").is_dir(),
                "incomplete volume; restore to a fresh disk"
            );
            if generation.is_some() {
                ensure!(
                    volume.root.join("members.json").is_file(),
                    "missing identity; restore to a fresh disk"
                );
            }
            let mut db = Database::open(Storage::Journaled(path)).await?;
            let verified = db.check_volume(&volume.workspace, false).await;
            db.close().await?;
            verified?;
        } else {
            ensure!(
                volume.head.is_some() || state.initialize,
                "no recovery point for replacement volume"
            );
            volume.initialize().await?;
        }
        volume.mark(None)?;
        Ok(volume)
    }

    async fn initialize(&self) -> Result<()> {
        for entry in fs::read_dir(&self.root)? {
            let name = entry?.file_name();
            ensure!(
                name == "lost+found" || name == ".workspace.lock",
                "unrecognized nonempty volume; refusing initialization"
            );
        }
        let stage = tempfile::Builder::new()
            .prefix(".restore-")
            .tempdir_in(&self.root)?;
        let mut images = Images::default();
        if let Some(head) = &self.head {
            for object in std::iter::once(&head.snapshot).chain(head.deltas.iter()) {
                let bytes = self.broker.download(object).await?;
                let mut entries = expand(&bytes)?;
                images.0.append(&mut entries.0);
            }
            host::unpack(stage.path(), &self.broker.download(&head.host).await?)?;
        } else {
            fs::create_dir(stage.path().join("plugins"))?;
        }
        let mut db = Database::open(Storage::Journaled(stage.path().join("store"))).await?;
        let restored = async {
            db.restore_images(images).await?;
            db.check_volume(&self.workspace, true).await
        }
        .await;
        db.close().await?;
        restored?;
        for entry in fs::read_dir(stage.path())? {
            let entry = entry?;
            fs::rename(entry.path(), self.root.join(entry.file_name()))?;
        }
        Ok(())
    }

    fn mark(&self, pending: Option<String>) -> Result<()> {
        let file = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(
            &file,
            &Marker {
                workspace: self.workspace.clone(),
                generation: self.head.as_ref().map(|h| h.generation.clone()),
                pending,
            },
        )?;
        file.as_file().sync_all()?;
        file.persist(self.root.join(MARKER))?;
        fs::File::open(&self.root)?.sync_all()?;
        Ok(())
    }

    async fn reconcile_pending(&mut self) -> Result<()> {
        if let Some(pending) = &self.uncertain {
            // Until the last commit is resolved we must retain both generations
            // in the marker. In particular a broker outage may outlast a tick.
            let state = self.broker.state().await?;
            ensure!(
                state.workspace == self.workspace,
                "wrong workspace at backup broker"
            );
            let actual = state.head.as_ref().map(|h| &h.generation);
            if actual == Some(pending) {
                self.head = state.head;
                self.stamp = None;
            } else {
                ensure!(
                    actual == self.head.as_ref().map(|h| &h.generation),
                    "another writer advanced the backup"
                );
            }
            self.mark(None)?;
            self.uncertain = None;
        }
        Ok(())
    }

    async fn flush(&mut self, reader: &Reader) -> Result<()> {
        self.reconcile_pending().await?;
        let stamp = host::stamp(&self.root)?;
        let prior = self.head.as_ref();
        let host_hash = if let Some(current) = prior.filter(|_| self.stamp.as_ref() == Some(&stamp))
        {
            current.host.clone()
        } else {
            let bytes = host::pack(&self.root, &stamp)?;
            let digest = hash(&bytes);
            if prior.is_none_or(|h| h.host != digest) {
                self.broker.put(&digest, bytes).await?;
            }
            digest
        };
        let mut batch = reader.read(prior.is_none()).await?;
        ensure!(
            host::stamp(&self.root)? == stamp,
            "workspace changed during backup; retry"
        );
        if prior.is_some_and(|h| h.host == host_hash) && batch.images.0.is_empty() {
            self.stamp = Some(stamp);
            return Ok(());
        }
        let full = prior.is_none_or(|h| h.deltas.len() >= MAX_DELTAS);
        if full && prior.is_some() {
            batch = reader.read(true).await?;
            ensure!(
                host::stamp(&self.root)? == stamp,
                "workspace changed during compaction"
            );
        }
        let mut snapshot = prior.map(|h| h.snapshot.clone()).unwrap_or_default();
        let mut deltas = prior.map(|h| h.deltas.clone()).unwrap_or_default();
        if full || !batch.images.0.is_empty() {
            let bytes = compress(&batch.images)?;
            let digest = hash(&bytes);
            self.broker.put(&digest, bytes).await?;
            if full {
                snapshot = digest;
                deltas.clear();
            } else {
                deltas.push(digest);
            }
        }
        let head = Head {
            version: 1,
            workspace: self.workspace.clone(),
            generation: uuid::Uuid::new_v4().simple().to_string(),
            previous: prior.map(|h| h.generation.clone()),
            snapshot,
            deltas,
            host: host_hash,
        };
        self.publish(head, stamp).await?;
        reader.acknowledge(batch).await
    }

    async fn publish(&mut self, head: Head, stamp: host::Stamp) -> Result<()> {
        self.mark(Some(head.generation.clone()))?;
        self.uncertain = Some(head.generation.clone());
        if let Err(error) = self.broker.commit(&head).await {
            // A lost response must not strand the upload, nor should it let
            // this process overwrite a competing writer's newer head.
            let state = self.broker.state().await?;
            if !state.head.is_some_and(|h| h.generation == head.generation) {
                return Err(error);
            }
        }
        self.head = Some(head);
        self.stamp = Some(stamp);
        self.mark(None)?;
        self.uncertain = None;
        Ok(())
    }

    pub async fn start(mut self, reader: Reader) -> Result<Worker> {
        self.flush(&reader).await?;
        let (stop, mut rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _=&mut rx=>break,
                    _=tokio::time::sleep(Duration::from_secs(10))=>{}
                }
                if let Err(error) = self.flush(&reader).await {
                    eprintln!("Workspace backup delayed: {error}");
                }
            }
            self
        });
        Ok(Worker { stop, task })
    }

    /// Shutdown drains accepted mutations first. Reopen after the service's
    /// close barrier, so the final flush includes its very last transaction.
    pub async fn finish(mut self) -> Result<()> {
        let mut db = Database::open(Storage::Journaled(self.root.join("store"))).await?;
        let reader = db
            .backup_reader()
            .context("reopened store has no backup journal")?;
        let result = self.flush(&reader).await;
        db.close().await?;
        result
    }
}

pub struct Worker {
    stop: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<Volume>,
}
impl Worker {
    pub async fn stop(self) -> Result<Volume> {
        let _ = self.stop.send(());
        Ok(self.task.await?)
    }
}
