//! A Runner commits the queue entry with the local row. A workspace commits
//! the writer fence and receipt with the authorized projection. No transport
//! owns durable state, and a failed send never re-executes a plugin mutation.
use crate::{DataSpace, Document, Error, Id, Result, Table, Transaction, json_object};
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

mod replay;

const MAX_PENDING: usize = 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_ROW: usize = 448 * 1024;
const CORRUPT: Error = Error::Invalid("invalid publication queue");

tokio::task_local! { static PRODUCER: String; }

/// Bound by the native action dispatcher. The identifier never goes on the
/// wire and two actions in the same plugin cannot reject each other's flush.
pub async fn within_action<T>(scope: String, task: impl Future<Output = T>) -> T {
    PRODUCER.scope(scope, task).await
}

pub(crate) fn producer() -> Option<String> {
    PRODUCER.try_with(Clone::clone).ok()
}

#[derive(Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
pub struct Status {
    pub head: u64,
    pub pending: usize,
    pub rejected: usize,
    pub bytes: usize,
}

#[derive(Default, Deserialize, Serialize)]
struct Queue {
    #[serde(flatten)]
    status: Status,
    #[serde(default)]
    replay: replay::Journal,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Publication {
    pub version: u64,
    pub record: Json,
}

fn host(table: &str, key: impl Into<String>) -> Result<Id> {
    Id::new(
        DataSpace::plugin("tokamaq.host")?.table(&Table::new(table)?)?,
        key,
    )
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn state_id() -> Result<Id> {
    host("publicationQueue", "state")
}

fn slot(position: u64) -> Result<Id> {
    host("publicationEntries", position.to_string())
}

async fn read_queue(tx: &mut Transaction) -> Result<Queue> {
    let Some(state) = tx.get(&state_id()?).await? else {
        return Ok(Queue::default());
    };
    let q: Queue = serde_json::from_value(state.into_json()).map_err(|_| CORRUPT)?;
    if q.status.pending > MAX_PENDING || q.status.bytes > MAX_BYTES {
        return Err(CORRUPT);
    }
    Ok(q)
}

async fn put(tx: &mut Transaction, id: &Id, value: Json) -> Result<()> {
    let fields = json_object(&value)?;
    if tx.get(id).await?.is_some() {
        Box::pin(tx.replace(id, fields)).await
    } else {
        Box::pin(tx.insert_keyed(id, fields)).await.map(drop)
    }
}

async fn save(tx: &mut Transaction, q: &Queue) -> Result<()> {
    put(tx, &state_id()?, json!(q)).await
}

pub(crate) async fn enqueue(tx: &mut Transaction, rows: Vec<Document>) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let mut q = read_queue(tx).await?;
    for doc in rows {
        let id = host("publicationWriters", digest(doc.id.to_string().as_bytes()))?;
        let version = match tx.get(&id).await? {
            None => 1,
            Some(row) => {
                let row = row.into_json();
                if row["rejected"] == true {
                    return Err(Error::Invalid("publication rejected; start a new attempt"));
                }
                row["version"]
                    .as_u64()
                    .and_then(|v| v.checked_add(1))
                    .ok_or(CORRUPT)?
            }
        };
        let item = Publication {
            version,
            record: doc.into_json(),
        };
        let payload = serde_json::to_string(&item).map_err(|_| CORRUPT)?;
        if payload.len() > MAX_ROW {
            return Err(Error::Invalid(
                "published record exceeds the delivery limit",
            ));
        }
        if q.status.pending >= MAX_PENDING || q.status.bytes + payload.len() > MAX_BYTES {
            return Err(Error::Invalid(
                "publication queue full; pause until delivery resumes",
            ));
        }
        let index = q
            .status
            .head
            .checked_add(q.status.pending as u64)
            .ok_or(CORRUPT)?;
        let entry = json_object(&json!({"payload": payload, "scope": tx.publication_scope}))?;
        tx.insert_keyed(&slot(index)?, entry).await?;
        put(tx, &id, json!({"version":version})).await?;
        q.status.bytes += payload.len();
        q.status.pending += 1;
    }
    save(tx, &q).await
}

impl Transaction {
    /// The store path already scopes workspace, member and plugin. Pin the
    /// remaining authority before loading a new bundle or resuming delivery.
    pub async fn bind_publication_owner(&mut self, device: &str, build: &str) -> Result<()> {
        let id = host("publicationQueue", "owner")?;
        if let Some(owner) = self.get(&id).await?.map(Document::into_json) {
            if owner["device"] != device {
                return Err(Error::Invalid("Runner store belongs to another device"));
            }
            if owner["build"] == build {
                return Ok(());
            }
        }
        let mut queue = read_queue(self).await?;
        if queue.status.pending != 0 {
            return Err(Error::Invalid(
                "drain pending publications with the original Runner build before upgrading",
            ));
        }
        if queue.status.head != 0 {
            queue.replay.clear(self).await?;
            save(self, &queue).await?;
        }
        put(self, &id, json!({"device":device, "build":build})).await
    }

    pub async fn publication_rejected(&mut self, space: &DataSpace, key: &str) -> Result<bool> {
        let id = space.id(key)?;
        let writer = host("publicationWriters", digest(id.to_string().as_bytes()))?;
        Ok(self
            .get(&writer)
            .await?
            .is_some_and(|row| row.into_json()["rejected"] == true))
    }

    pub async fn publication_status(&mut self) -> Result<Status> {
        Ok(read_queue(self).await?.status)
    }

    pub async fn publication_status_for(&mut self, scope: &str) -> Result<Status> {
        let mut status = self.publication_status().await?;
        let rejected = host("publicationFailures", digest(scope.as_bytes()))?;
        status.rejected = usize::from(self.get(&rejected).await?.is_some());
        Ok(status)
    }

    /// Keep a single version per writer in a network batch. On a lost reply,
    /// its retry can always match the workspace's most recent receipt.
    pub async fn publication_batch(&mut self) -> Result<Vec<Publication>> {
        let q = read_queue(self).await?;
        if let Some(item) = q.replay.current(self).await? {
            return Ok(vec![item]);
        }
        let status = q.status;
        let mut seen = std::collections::BTreeSet::new();
        let mut batch = Vec::new();
        let mut bytes = 0;
        for n in 0..status.pending.min(16) {
            let (item, size, _) = read_entry(self, status.head + n as u64).await?;
            let id = item.record["_id"].as_str().ok_or(CORRUPT)?;
            if bytes + size > 768 * 1024 || !seen.insert(id.to_owned()) {
                break;
            }
            if status.rejected > 0 && self.writer_rejected(id).await? {
                break;
            }
            bytes += size;
            batch.push(item);
        }
        Ok(batch)
    }

    pub async fn pending_publication(&mut self) -> Result<Option<Publication>> {
        let q = read_queue(self).await?;
        if q.status.pending == 0 {
            return Ok(None);
        }
        let (item, _, _) = read_entry(self, q.status.head).await?;
        Ok(Some(item))
    }

    /// Only delete the exact head that was acknowledged. A second sender
    /// racing to finish an old request must not consume the next operation.
    pub async fn confirm_publication(&mut self, item: &Publication, accepted: bool) -> Result<()> {
        let mut q = read_queue(self).await?;
        if q.status.pending == 0 {
            return Ok(());
        }
        let (head, size, scope) = read_entry(self, q.status.head).await?;
        if let Some(replaying) = q.replay.current(self).await? {
            if &replaying != item {
                return Ok(());
            }
            if accepted {
                q.replay.advance(&head, item)?;
                return save(self, &q).await;
            }
            q.replay.cancel();
        } else if &head != item {
            return Ok(());
        } else if accepted {
            q.replay.retain(self, item, size).await?;
        }
        if !accepted {
            let key = item.record["_id"].as_str().ok_or(CORRUPT)?;
            let id = host("publicationWriters", digest(key.as_bytes()))?;
            self.patch(&id, json_object(&json!({"rejected":true}))?)
                .await?;
        }
        self.finish_entry(&mut q, size, scope, accepted).await?;
        // An older version of this row can be rejected while later versions
        // are already queued. Never send them or block the next healthy turn.
        while q.status.pending > 0 && q.status.rejected > 0 {
            let (next, size, scope) = read_entry(self, q.status.head).await?;
            if !self
                .writer_rejected(next.record["_id"].as_str().ok_or(CORRUPT)?)
                .await?
            {
                break;
            }
            self.finish_entry(&mut q, size, scope, false).await?;
        }
        save(self, &q).await
    }

    async fn writer_rejected(&mut self, key: &str) -> Result<bool> {
        let id = host("publicationWriters", digest(key.as_bytes()))?;
        Ok(self.get(&id).await?.ok_or(CORRUPT)?.into_json()["rejected"] == true)
    }

    async fn finish_entry(
        &mut self,
        q: &mut Queue,
        size: usize,
        scope: Option<String>,
        accepted: bool,
    ) -> Result<()> {
        if !accepted {
            if let Some(scope) = scope {
                put(
                    self,
                    &host("publicationFailures", digest(scope.as_bytes()))?,
                    json!({"failed":true}),
                )
                .await?;
            }
            q.status.rejected += 1;
        }
        self.delete(&slot(q.status.head)?).await?;
        q.status.head = q.status.head.checked_add(1).ok_or(CORRUPT)?;
        q.status.pending -= 1;
        q.status.bytes = q.status.bytes.checked_sub(size).ok_or(CORRUPT)?;
        Ok(())
    }
}

async fn read_entry(
    tx: &mut Transaction,
    pos: u64,
) -> Result<(Publication, usize, Option<String>)> {
    let row = tx.get(&slot(pos)?).await?.ok_or(CORRUPT)?.into_json();
    let payload = row["payload"].as_str().ok_or(CORRUPT)?;
    let item = serde_json::from_str(payload).map_err(|_| CORRUPT)?;
    Ok((
        item,
        payload.len(),
        row["scope"].as_str().map(str::to_owned),
    ))
}

/// The caller commits Apply only after the receiving plugin has authorized
/// this particular writer and transition. No JS runs on an exact retry.
pub enum Decision {
    Apply(Json),
    Duplicate,
    Rejected,
    Gap(u64),
}

impl Publication {
    /// Stage the projection and its receipt in the *same* transaction as the
    /// receiving mutation. Writer identity comes from the authenticated peer.
    pub async fn prepare(
        &self,
        tx: &mut Transaction,
        space: &DataSpace,
        user: &str,
        device: &str,
    ) -> Result<Decision> {
        let wire = serde_json::to_vec(self).map_err(|_| CORRUPT)?;
        if wire.len() > MAX_ROW || self.version == 0 || tx.is_runner_store() {
            return Ok(Decision::Rejected);
        }
        let Some(key) = self.record["_id"].as_str() else {
            return Ok(Decision::Rejected);
        };
        let Ok(id) = key.parse::<Id>() else {
            return Ok(Decision::Rejected);
        };
        let Ok(logical) = space.present_id(&id) else {
            return Ok(Decision::Rejected);
        };
        if !tx.is_published(id.table()) || key.len() > 512 {
            return Ok(Decision::Rejected);
        }
        let Some((_, name)) = logical.split_once('/') else {
            return Ok(Decision::Rejected);
        };
        let (table, _) = name.split_once(':').ok_or(CORRUPT)?;
        let receipt_id = host("publicationReceipts", digest(key.as_bytes()))?;
        let hash = digest(&wire);
        let receipt = tx.get(&receipt_id).await?.map(Document::into_json);
        let mut last = 0;
        if let Some(row) = &receipt {
            if row["user"] != user || row["device"] != device {
                return Ok(Decision::Rejected);
            }
            last = row["version"].as_u64().ok_or(CORRUPT)?;
            if self.version <= last {
                return Ok(if last == self.version && row["digest"] == hash {
                    Decision::Duplicate
                } else {
                    Decision::Rejected
                });
            }
        }
        if self.version != last.checked_add(1).ok_or(CORRUPT)? {
            return Ok(Decision::Gap(last + 1));
        }
        let existing = tx.get(&id).await?;
        if existing.is_some() != receipt.is_some() {
            return Ok(Decision::Rejected);
        }
        let mut json = self.record.clone();
        let fields = json.as_object_mut().ok_or(CORRUPT)?;
        fields.remove("_id");
        fields.remove("_creationTime");
        let fields = json_object(&json)?;
        let candidate = Document {
            id: id.clone(),
            creation_time: 0,
            fields: fields.clone(),
        };
        if tx.published_record(&candidate).as_ref() != Some(&candidate) {
            return Ok(Decision::Rejected);
        }
        tx.allow_publication();
        let operation = if existing.is_some() {
            Box::pin(tx.replace(&id, fields)).await
        } else {
            Box::pin(tx.insert_keyed(&id, fields)).await.map(drop)
        };
        // Author code never inherits the engine's projection write privilege.
        tx.allow_publication = false;
        operation?;
        let record = space.document(tx.get(&id).await?.ok_or(CORRUPT)?)?;
        let previous = existing.map(|row| space.document(row)).transpose()?;
        put(
            tx,
            &receipt_id,
            json!({"user":user, "device":device,"version":self.version,"digest":hash}),
        )
        .await?;
        Ok(Decision::Apply(
            json!({"table":table,"record":record,"previous":previous,"version":self.version}),
        ))
    }
}
