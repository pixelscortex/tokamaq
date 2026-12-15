use super::*;

impl Transaction {
    pub(super) async fn stage_publications(&mut self) -> Result<()> {
        let mut rows = Vec::new();
        for (key, write) in &self.pending_remote {
            match write {
                RemoteWrite::Upsert(doc) => {
                    if let Some(record) = self.published_record(doc) {
                        rows.push(record);
                    }
                }
                RemoteWrite::Delete if self.is_published(key.parse::<Id>()?.table()) => {
                    return Err(Error::Invalid("published records cannot be deleted"));
                }
                RemoteWrite::Delete => {}
            }
        }
        crate::publication::enqueue(self, rows).await
    }
}
