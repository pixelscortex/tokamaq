use crate::{
    Error,
    actions::Machines,
    plugins::Loaded,
    service::{
        Command,
        storage::{StorageCommand, settle_upload, storage_call},
    },
    storage::{self, FileRecord, Folder, OpenUpload, UploadLease},
};
use engine::{CallError, OpRegistry};
use serde_json::{Value as Json, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    fs::{File, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{Mutex, mpsc},
};

const CONTENT_LIMIT: u64 = 32 * 1024 * 1024;
// Hex doubles the wire size; leave room for the JSON envelope in either direction.
const CHUNK_SIZE: usize = 128 * 1024;
const LIMIT_ERROR: &str = "storage contents are limited to 32 MiB; use the upload URL and the download link for bigger files";

pub(super) fn register(
    ops: &mut OpRegistry,
    commands: mpsc::WeakSender<Command>,
    generation: Arc<Loaded>,
    owner: &str,
    machines: Arc<Machines>,
) -> Result<(), engine::Error> {
    let storage = Arc::new(ActionStorage {
        commands,
        generation,
        owner: owner.into(),
        machines,
        uploads: Mutex::default(),
    });
    for name in [
        "storage.get",
        "storage.byPath",
        "storage.list",
        "storage.url",
        "storage.upload",
        "storage.delete",
        "storage.readChunk",
        "storage.beginStore",
        "storage.appendStore",
        "storage.finishStore",
        "storage.abortStore",
    ] {
        let storage = storage.clone();
        ops.register_call(name, move |payload| storage.clone().run(name, payload))?;
    }
    Ok(())
}

struct ActionStorage {
    commands: mpsc::WeakSender<Command>,
    generation: Arc<Loaded>,
    owner: Arc<str>,
    machines: Arc<Machines>,
    uploads: Mutex<HashMap<String, PendingStore>>,
}

impl ActionStorage {
    async fn run(self: Arc<Self>, op: &'static str, payload: Json) -> Result<Json, CallError> {
        match op {
            "storage.beginStore"
            | "storage.appendStore"
            | "storage.finishStore"
            | "storage.abortStore" => {
                // A dropped operation must not interrupt part creation or the
                // interval between renaming the blob and committing its record.
                tokio::spawn(async move { self.write(op, payload).await })
                    .await
                    .map_err(message)?
            }
            _ => self.read(op, payload).await,
        }
    }

    async fn read(&self, op: &str, payload: Json) -> Result<Json, CallError> {
        let commands = self.commands.upgrade().ok_or("server is closed")?;
        match op {
            "storage.get" | "storage.url" | "storage.readChunk" => {
                let id = required_text(&payload, "id")?.to_owned();
                let (file, folder) =
                    storage_call(&commands, |reply| StorageCommand::ActionFile(id, reply))
                        .await
                        .map_err(message)?;
                let file = file.filter(|file| file.plugin == *self.owner);
                match op {
                    "storage.get" => Ok(file.map_or(Json::Null, storage::present)),
                    "storage.url" => {
                        Ok(json!(file.as_ref().map(|file| {
                            storage::download_link(self.machines.public_url(), file)
                        })))
                    }
                    _ => {
                        let file = file.ok_or("storage file does not exist in this plugin")?;
                        read_chunk(&folder, &file, &payload).await
                    }
                }
            }
            "storage.byPath" => {
                let path = required_text(&payload, "path")?.to_owned();
                let file = storage_call(&commands, |reply| {
                    StorageCommand::ByPath(self.owner.to_string(), path, reply)
                })
                .await
                .map_err(message)?;
                Ok(file.map_or(Json::Null, storage::present))
            }
            "storage.list" => {
                let prefix = optional_text(&payload, "prefix")?.map(str::to_owned);
                let files = storage_call(&commands, |reply| {
                    StorageCommand::List(self.owner.to_string(), prefix, reply)
                })
                .await
                .map_err(message)?;
                Ok(Json::Array(
                    files.into_iter().map(storage::present).collect(),
                ))
            }
            "storage.upload" => {
                let rules = self.rules(&payload)?;
                let link = storage_call(&commands, |reply| {
                    StorageCommand::OpenAction(self.generation.clone(), rules, reply)
                })
                .await
                .map_err(message)?;
                Ok(json!({ "url": link.url }))
            }
            "storage.delete" => Err("storage.delete is only available in mutations".into()),
            _ => unreachable!("registry contains only storage operations"),
        }
    }

    fn rules(&self, payload: &Json) -> Result<OpenUpload, CallError> {
        storage::upload_rules(
            &self.generation.descriptor,
            &self.owner,
            required_text(payload, "field")?,
            optional_text(payload, "path")?.map(str::to_owned),
            optional_text(payload, "name")?.map(str::to_owned),
        )
        .map_err(message)
    }

    async fn write(&self, op: &str, payload: Json) -> Result<Json, CallError> {
        if op == "storage.beginStore" {
            return self.begin_store(&payload).await;
        }
        let id = required_text(&payload, "upload")?;
        let mut uploads = self.uploads.lock().await;
        let upload = uploads.remove(id);
        if op == "storage.abortStore" {
            drop(uploads);
            if let Some(upload) = upload {
                upload.discard().await;
            }
            return Ok(Json::Null);
        }
        let mut upload = upload.ok_or("storage upload does not exist in this action")?;
        if op == "storage.appendStore" {
            match upload.append(&payload).await {
                Ok(()) => {
                    uploads.insert(id.to_owned(), upload);
                    return Ok(Json::Null);
                }
                Err(error) => {
                    drop(uploads);
                    upload.discard().await;
                    return Err(error);
                }
            }
        }
        drop(uploads);
        let result = upload.finish().await;
        if result.is_err() {
            upload.discard().await;
        }
        result
    }

    async fn begin_store(&self, payload: &Json) -> Result<Json, CallError> {
        let length = integer(payload, "length")?;
        check_limit(length)?;
        let rules = self.rules(payload)?;
        if length > rules.max_size {
            return Err(format!(
                "storage file exceeds the field's maximum size of {} bytes",
                rules.max_size
            )
            .into());
        }
        let declared_type = storage::declared_type(optional_text(payload, "type")?);
        let commands = self.commands.upgrade().ok_or("server is closed")?;
        let (lease, folder) = storage_call(&commands, |reply| {
            StorageCommand::BeginStore(self.generation.clone(), rules, length, declared_type, reply)
        })
        .await
        .map_err(message)?;
        let id = lease.record.id.clone();
        let state = PendingStore {
            inner: Some(Store {
                lease,
                folder,
                commands: self.commands.clone(),
            }),
        };
        self.uploads.lock().await.insert(id.clone(), state);
        Ok(json!(id))
    }
}

struct PendingStore {
    inner: Option<Store>,
}

impl PendingStore {
    async fn append(&mut self, payload: &Json) -> Result<(), CallError> {
        let store = self.inner.as_mut().ok_or("storage upload is gone")?;
        store.append(payload).await
    }

    async fn finish(&mut self) -> Result<Json, CallError> {
        let store = self.inner.as_ref().ok_or("storage upload is gone")?;
        let id = store.finish().await?;
        self.inner = None;
        Ok(json!(id))
    }

    async fn discard(mut self) {
        if let Some(store) = self.inner.take() {
            store.discard().await;
        }
    }
}

impl Drop for PendingStore {
    fn drop(&mut self) {
        // The child can exit without running the SDK's cleanup.
        if let Some(store) = self.inner.take() {
            tokio::spawn(store.discard());
        }
    }
}

struct Store {
    lease: UploadLease,
    folder: Arc<Folder>,
    commands: mpsc::WeakSender<Command>,
}

impl Store {
    async fn append(&mut self, payload: &Json) -> Result<(), CallError> {
        let encoded = required_text(payload, "chunk")?;
        let record = &mut self.lease.record;
        let length = record
            .length
            .ok_or("storage upload has no expected length")?;
        if encoded.is_empty()
            || encoded.len() > CHUNK_SIZE * 2
            || (encoded.len() / 2) as u64 > length - record.received
        {
            return Err("invalid storage upload chunk length".into());
        }
        let bytes = hex::decode(encoded).map_err(|_| "invalid storage upload chunk encoding")?;
        if self.lease.active.cancelled.is_cancelled() {
            return Err("the upload is gone".into());
        }
        let part = self.folder.part(&record.id);
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(part)
            .await
            .map_err(message)?;
        file.write_all(&bytes).await.map_err(message)?;
        file.flush().await.map_err(message)?;
        record.received += bytes.len() as u64;
        Ok(())
    }

    async fn finish(&self) -> Result<String, CallError> {
        let record = &self.lease.record;
        if Some(record.received) != record.length {
            return Err("storage upload did not receive its expected length".into());
        }
        if self.lease.active.cancelled.is_cancelled() {
            return Err("the upload is gone".into());
        }
        let part = self.folder.part(&record.id);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part)
            .await
            .map_err(message)?;
        file.sync_data().await.map_err(message)?;
        drop(file);
        let file = storage::inspect(record, &part)
            .await
            .map_err(message)?
            .ok_or("storage file type is not accepted by this field")?;
        let id = file.id.clone();
        let commands = self.commands.upgrade().ok_or("server is closed")?;
        storage::publish(&self.folder, &part, file, |file| {
            settle_upload(&commands, |reply| {
                StorageCommand::Finish(record.id.clone(), file, reply)
            })
        })
        .await
        .map_err(message)?;
        Ok(id)
    }

    async fn discard(self) {
        let id = &self.lease.record.id;
        if let Err(error) = storage::unlink(&self.folder.part(id)).await {
            eprintln!("Could not discard storage part {id}: {error}");
        }
        if let Some(commands) = self.commands.upgrade()
            && let Err(error) = settle_upload(&commands, |reply| {
                StorageCommand::AbortStore(id.clone(), reply)
            })
            .await
            && !matches!(error, storage::Error::Service(Error::Closed))
        {
            eprintln!("Could not discard storage upload {id}: {error}");
        }
    }
}

async fn read_chunk(
    folder: &Folder,
    record: &FileRecord,
    payload: &Json,
) -> Result<Json, CallError> {
    check_limit(record.size)?;
    let offset = integer(payload, "offset")?;
    let remaining = record
        .size
        .checked_sub(offset)
        .ok_or("storage read offset is past the end of the file")?;
    let mut bytes = vec![0; remaining.min(CHUNK_SIZE as u64) as usize];
    if !bytes.is_empty() {
        if let Some(broker) = folder.broker() {
            bytes = broker
                .read_range(&record.id, offset, bytes.len() as u64)
                .await
                .map_err(message)?;
        } else {
            let mut file = File::open(folder.blob(&record.id)).await.map_err(message)?;
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(message)?;
            file.read_exact(&mut bytes).await.map_err(message)?;
        }
    }
    Ok(json!({ "size": record.size, "chunk": hex::encode(bytes) }))
}

fn check_limit(size: u64) -> Result<(), CallError> {
    if size > CONTENT_LIMIT {
        return Err(LIMIT_ERROR.into());
    }
    Ok(())
}

fn message(error: impl std::fmt::Display) -> CallError {
    error.to_string().into()
}

fn required_text<'a>(payload: &'a Json, name: &str) -> Result<&'a str, CallError> {
    payload[name]
        .as_str()
        .ok_or_else(|| format!("storage {name} must be a string").into())
}

fn optional_text<'a>(payload: &'a Json, name: &str) -> Result<Option<&'a str>, CallError> {
    payload
        .get(name)
        .map(|_| required_text(payload, name))
        .transpose()
}

fn integer(payload: &Json, name: &str) -> Result<u64, CallError> {
    payload[name]
        .as_u64()
        .ok_or_else(|| format!("storage {name} must be a nonnegative integer").into())
}
