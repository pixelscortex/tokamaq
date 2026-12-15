//! A rejection changes the host's outbox, not the plugin's query result.
//! Remember only subscribed writer IDs and recheck them on rejection. A fresh
//! read after restart must also respect the persistent rejection marker.
use super::store::Store;
use serde_json::Value;
use server::{Event, Server};
use std::collections::BTreeMap;
use tokio::sync::watch;

pub(super) struct Previews<'a> {
    server: &'a Server,
    plugin: &'a str,
    pub(super) failures: watch::Receiver<bool>,
    active: BTreeMap<u64, String>,
}

fn writer(value: &Value) -> Option<&str> {
    value.get("key")?.as_str()?;
    value.get("version")?.as_u64()?;
    value.get("value")?;
    value.get("writer")?.as_str()
}

impl<'a> Previews<'a> {
    pub(super) fn new(store: &Store, server: &'a Server, plugin: &'a str) -> Self {
        Self {
            server,
            plugin,
            failures: store.failures.subscribe(),
            active: BTreeMap::new(),
        }
    }

    pub(super) async fn check(&mut self, mut event: Event) -> Result<Event, String> {
        let (subscription, result) = match &mut event {
            Event::Subscription { id, result, .. } => {
                self.active.remove(id);
                (Some(*id), result)
            }
            Event::Response { result, .. } => (None, result),
            Event::Unsubscribed { id } => {
                self.active.remove(id);
                return Ok(event);
            }
            Event::PluginChanged { .. } => return Ok(event),
        };
        if let Some(key) = result.as_ref().ok().and_then(writer) {
            let has_rejections = *self.failures.borrow();
            if has_rejections && self.server.publication_rejected(self.plugin, key).await? {
                *result = Err("publicationRejected".into());
            } else if let Some(id) = subscription {
                self.active.insert(id, key.to_owned());
            }
        }
        Ok(event)
    }

    pub(super) async fn rejections(&mut self) -> Result<Vec<Event>, String> {
        let mut rejected = Vec::new();
        for (&id, key) in &self.active {
            if self.server.publication_rejected(self.plugin, key).await? {
                rejected.push(Event::Subscription {
                    id,
                    result: Err("publicationRejected".into()),
                    error: None,
                });
            }
        }
        for event in &rejected {
            if let Event::Subscription { id, .. } = event {
                self.active.remove(id);
            }
        }
        Ok(rejected)
    }
}
