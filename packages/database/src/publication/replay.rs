//! A workspace restored from backup may ask for an already acknowledged
//! prefix. Keep a bounded, same-build history of projections, never actions.
use super::*;
use std::collections::VecDeque;

const MAX_HISTORY: usize = 256;

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Journal {
    entries: VecDeque<(String, usize)>,
    bytes: usize,
    cursor: Option<String>,
}

fn key(item: &Publication, version: u64) -> Result<String> {
    let writer = item.record["_id"].as_str().ok_or(CORRUPT)?;
    Ok(digest(format!("{writer}\0{version}").as_bytes()))
}

fn entry(key: &str) -> Result<Id> {
    host("publicationHistory", key)
}

impl Journal {
    async fn evict(&mut self, tx: &mut Transaction) -> Result<()> {
        let (key, size) = self.entries.pop_front().ok_or(CORRUPT)?;
        self.bytes = self.bytes.checked_sub(size).ok_or(CORRUPT)?;
        tx.delete(&entry(&key)?).await
    }

    pub(super) async fn clear(&mut self, tx: &mut Transaction) -> Result<()> {
        while !self.entries.is_empty() {
            self.evict(tx).await?;
        }
        self.cancel();
        Ok(())
    }

    pub(super) async fn retain(
        &mut self,
        tx: &mut Transaction,
        item: &Publication,
        size: usize,
    ) -> Result<()> {
        while self.entries.len() >= MAX_HISTORY || self.bytes + size > MAX_BYTES {
            self.evict(tx).await?;
        }
        let key = key(item, item.version)?;
        let payload = serde_json::to_string(item).map_err(|_| CORRUPT)?;
        tx.insert_keyed(&entry(&key)?, json_object(&json!({"payload":payload}))?)
            .await?;
        self.entries.push_back((key, size));
        self.bytes += size;
        Ok(())
    }

    pub(super) async fn current(&self, tx: &mut Transaction) -> Result<Option<Publication>> {
        let Some(key) = &self.cursor else {
            return Ok(None);
        };
        let row = tx.get(&entry(key)?).await?.ok_or(CORRUPT)?.into_json();
        serde_json::from_str(row["payload"].as_str().ok_or(CORRUPT)?)
            .map(Some)
            .map_err(|_| CORRUPT)
    }

    pub(super) fn cancel(&mut self) {
        self.cursor = None;
    }

    pub(super) fn advance(&mut self, head: &Publication, item: &Publication) -> Result<()> {
        let next = item.version.checked_add(1).ok_or(CORRUPT)?;
        self.cursor = if next == head.version {
            None
        } else {
            Some(key(head, next)?)
        };
        Ok(())
    }
}

impl Transaction {
    /// Answer only a gap for the exact in-flight item. A missing prefix
    /// outside the journal cannot be synthesized from a newer projection.
    /// Fence that writer and notify its action instead of stalling all others.
    pub async fn replay_publication(&mut self, item: &Publication, expected: u64) -> Result<()> {
        if expected == 0 || expected >= item.version {
            return Err(Error::Invalid("invalid publication gap"));
        }
        let mut q = read_queue(self).await?;
        let current = match q.replay.current(self).await? {
            Some(current) => current,
            None => {
                let Some(head) = self.pending_publication().await? else {
                    return Ok(());
                };
                head
            }
        };
        if &current != item {
            return Ok(());
        }
        let requested = key(item, expected)?;
        if !q.replay.entries.iter().any(|(id, _)| id == &requested) {
            return self.confirm_publication(item, false).await;
        }
        q.replay.cursor = Some(requested);
        save(self, &q).await
    }
}
