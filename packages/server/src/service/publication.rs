//! Both the desktop and a remote peer use this path. Only an authenticated
//! personal Runner can submit a projection; window RPCs have no such command.
use super::*;
use crate::{
    data::publication::{Decision, Publication, Status},
    identity::AuthContext,
};
use serde_json::json;

type Reply<T> = oneshot::Sender<Result<T, String>>;

enum Delivery {
    Ack(bool),
    Gap(u64),
}

pub(crate) enum Request {
    Pending(Reply<Option<Json>>),
    Status(Option<String>, Reply<Status>),
    Rejected(String, String, Reply<bool>),
    Confirm(Json, Json, Reply<()>),
    Receive(AuthContext, String, String, Json, Reply<Json>),
}

impl Server {
    async fn publication_request<T>(
        &self,
        make: impl FnOnce(Reply<T>) -> Request,
    ) -> Result<T, String> {
        let (reply, rx) = oneshot::channel();
        admit(&self.commands, Command::Publication(Box::new(make(reply))))
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|_| Error::Closed.to_string())?
    }

    pub async fn pending_publication(&self) -> Result<Option<Json>, String> {
        self.publication_request(Request::Pending).await
    }

    pub async fn publication_status(&self) -> Result<Status, String> {
        self.publication_request(|reply| Request::Status(None, reply))
            .await
    }

    pub async fn publication_status_for(&self, scope: &str) -> Result<Status, String> {
        self.publication_request(|reply| Request::Status(Some(scope.to_owned()), reply))
            .await
    }

    pub async fn publication_rejected(&self, plugin: &str, writer: &str) -> Result<bool, String> {
        self.publication_request(|reply| Request::Rejected(plugin.into(), writer.into(), reply))
            .await
    }

    pub async fn confirm_publication(&self, batch: Json, response: Json) -> Result<(), String> {
        self.publication_request(|reply| Request::Confirm(batch, response, reply))
            .await
    }

    pub async fn publish(
        &self,
        auth: &AuthContext,
        plugin: &str,
        build: &str,
        batch: Json,
    ) -> Result<Json, String> {
        self.publication_request(|reply| {
            Request::Receive(auth.clone(), plugin.into(), build.into(), batch, reply)
        })
        .await
    }
}

impl Coordinator {
    pub(super) async fn publication(&mut self, request: Request) {
        match request {
            Request::Pending(reply) => {
                let pending = async {
                    let mut tx = self.database.read_only().await?;
                    let batch = tx.publication_batch().await?;
                    tx.rollback().await?;
                    Ok::<_, crate::data::Error>((!batch.is_empty()).then(|| json!(batch)))
                }
                .await;
                let _ = reply.send(pending.map_err(|e| e.to_string()));
            }
            Request::Status(scope, reply) => {
                let status = async {
                    let mut tx = self.database.read_only().await?;
                    let state = match scope {
                        Some(scope) => tx.publication_status_for(&scope).await?,
                        None => tx.publication_status().await?,
                    };
                    tx.rollback().await?;
                    Ok::<_, crate::data::Error>(state)
                }
                .await;
                let _ = reply.send(status.map_err(|e| e.to_string()));
            }
            Request::Rejected(plugin, writer, reply) => {
                let result = async {
                    let space = crate::data::DataSpace::plugin(&plugin)?;
                    let mut tx = self.database.read_only().await?;
                    let rejected = tx.publication_rejected(&space, &writer).await?;
                    tx.rollback().await?;
                    Ok::<_, crate::data::Error>(rejected)
                }
                .await;
                let _ = reply.send(result.map_err(|e| e.to_string()));
            }
            Request::Confirm(batch, response, reply) => {
                let confirmed = Box::pin(self.confirm_batch(batch, response)).await;
                let _ = reply.send(confirmed.map_err(|e| e.to_string()));
            }
            Request::Receive(auth, plugin, build, batch, reply) => {
                let _ = reply.send(self.receive_batch(auth, &plugin, &build, batch).await);
            }
        }
    }

    async fn confirm_batch(&mut self, batch: Json, response: Json) -> anyhow::Result<()> {
        let items: Vec<Publication> = serde_json::from_value(batch)?;
        let mut tx = self.database.begin().await?;
        if let Some(expected) = response["expected"].as_u64() {
            let item = items
                .first()
                .ok_or_else(|| anyhow::anyhow!("empty publication"))?;
            tx.replay_publication(item, expected).await?;
        } else {
            let accepted: Vec<bool> = serde_json::from_value(response["accepted"].clone())?;
            anyhow::ensure!(
                !accepted.is_empty() && accepted.len() <= items.len(),
                "invalid publication acknowledgement"
            );
            for (item, ack) in items.iter().zip(accepted) {
                tx.confirm_publication(item, ack).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn receive_batch(
        &mut self,
        auth: AuthContext,
        plugin: &str,
        build: &str,
        batch: Json,
    ) -> Result<Json, String> {
        let Json::Array(items) = batch else {
            return Err("invalid publication batch".into());
        };
        if items.is_empty() || items.len() > 16 {
            return Err("invalid publication count".into());
        }
        let mut accepted = Vec::with_capacity(items.len());
        for item in items {
            match self
                .receive_publication(auth.clone(), plugin, build, item)
                .await
            {
                Ok(Delivery::Ack(result)) => accepted.push(result),
                Ok(Delivery::Gap(expected)) if accepted.is_empty() => {
                    return Ok(json!({"expected":expected}));
                }
                Ok(Delivery::Gap(_)) => break,
                Err(error) if accepted.is_empty() => return Err(error),
                Err(_) => break,
            }
        }
        Ok(json!({"accepted":accepted}))
    }

    async fn receive_publication(
        &mut self,
        auth: AuthContext,
        plugin: &str,
        build: &str,
        batch: Json,
    ) -> Result<Delivery, String> {
        use Delivery::Ack;
        let Some(loaded) = &self.plugins else {
            return Err("workspace plugins unavailable".into());
        };
        if !auth.is_person() || plugin == "tokamaq.host" {
            return Ok(Ack(false));
        }
        if !auth.is_on_this_machine() {
            let link = self.runner.database_link(&auth, &auth.device.id)?;
            if link.current(&self.plugins)? != auth {
                return Ok(Ack(false));
            }
        }
        let Some(artifact) = loaded.catalog.plugins.get(plugin) else {
            return Err("workspace plugin unavailable".into());
        };
        let manifest = &artifact.manifest;
        let hash = manifest
            .entries
            .runner_db
            .as_ref()
            .and_then(|entry| manifest.hashes.get(&entry.code));
        if hash.map(String::as_str) != Some(build) {
            return Err("waiting for matching publication build".into());
        }
        let name = format!("{plugin}/publication:receive");
        let Some(target) = loaded.targets.get(&name) else {
            return Ok(Ack(false));
        };
        if target.owner != plugin
            || target.visibility != Visibility::Internal
            || target.kind != FunctionKind::Mutation
        {
            return Ok(Ack(false));
        }
        let Ok(item) = serde_json::from_value::<Publication>(batch) else {
            return Ok(Ack(false));
        };
        let mut tx = self.database.begin().await.map_err(|e| e.to_string())?;
        let decision =
            Box::pin(item.prepare(&mut tx, &target.space, &auth.user.id, &auth.device.id)).await;
        let args = match decision {
            Ok(Decision::Apply(args)) => args,
            other => {
                tx.rollback().await.map_err(|e| e.to_string())?;
                return match other {
                    Ok(Decision::Duplicate) => Ok(Ack(true)),
                    Ok(Decision::Gap(expected)) => Ok(Delivery::Gap(expected)),
                    Err(crate::data::Error::Database(e)) => Err(e.to_string()),
                    _ => Ok(Ack(false)),
                };
            }
        };
        let (call, rejected) = Box::pin(host::invoke_transaction(
            tx,
            &self.pool,
            host::Invocation {
                machines: self.runner.clone(),
                storage: self.storage_records.tables(),
                storage_folder: &self.storage_folder,
                bundle: self.bundle.clone(),
                name: &name,
                args,
                mutation: true,
                space: &self.space,
                plugins: self.plugins.clone(),
                determinism: engine::Determinism::default(),
                note: Some(auth).into(),
            },
        ))
        .await;
        if call.conflict || (!rejected && call.result.is_err()) {
            return Err("publication outcome unknown; retry".into());
        }
        Ok(Ack(!rejected))
    }
}
