//! Public IPC and relay requests enter ordered server sessions. Private
//! transaction calls can only originate in an already admitted action.

use super::{Grant, Link, previews::Previews, store::Store};
use crate::local::{Artifact, send};
use axum::extract::ws::{Message, WebSocket};
use serde_json::{Value, json};
use server::{
    Event, Server, Session,
    machine_wire::{self, RunnerOperation},
    protocol::Request,
};
use std::sync::Arc;

impl Grant {
    /// Only a native invocation of a verified direct root can reach this
    /// route. A window cannot submit its own continuation or root arguments.
    pub(crate) async fn workspace_operation(
        &self,
        build: &Artifact,
        call: RunnerOperation,
    ) -> Result<Value, String> {
        if call.parents.is_empty() {
            self.allow_action(build, &call.root)?;
        } else {
            self.check(build)?;
        }
        let link = match self.link.as_ref() {
            Link::Local(server) => {
                return server
                    .local_runner_operation(&self.auth, call, self.scope(&build.id)?.clone())
                    .await;
            }
            Link::Remote(link) => link,
        };
        // Await reconnection only before dispatch. A dropped in-flight
        // request has an unknown outcome and must not be replayed.
        let scope = self.scope(&build.id)?;
        let peer = loop {
            let renewed = self.renewed.notified();
            {
                let remote = link.lock().expect("remote link");
                if remote.expires.is_none() && !remote.peer.stop().is_cancelled() {
                    break remote.peer.clone();
                }
            }
            tokio::select! {
                () = scope.cancelled() => return Err("Runner binding expired".into()),
                () = renewed => {},
            }
        };
        peer.call(
            peer.next_id(),
            machine_wire::Request::RunnerOperation { call },
        )
        .await
        .map_err(|err| engine::CallError::from(err).message)
    }

    pub(crate) async fn window(
        self: &Arc<Self>,
        socket: &mut WebSocket,
        plugin: &str,
        build: &str,
    ) -> Result<(), String> {
        let scope = self.scope(plugin)?;
        let store = self.store(plugin, build)?;
        let backend = store.server(self, plugin).await?;
        let mut session = self.session(&backend).await?;
        let mut previews = Previews::new(store, &backend, plugin);
        send(socket, json!({"type":"ready"})).await?;
        loop {
            tokio::select! {
                biased;
                () = scope.cancelled() => return Err("Runner binding expired".into()),
                _ = previews.failures.changed() => {
                    for event in previews.rejections().await? {
                        send(socket, json!(event)).await?;
                    }
                }
                event = session.recv() => {
                    let event = event.map_err(|e| e.to_string())?.ok_or("Runner store closed")?;
                    let event = previews.check(event).await?;
                    send(socket, json!(event)).await?;
                }
                message = socket.recv() => match message {
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(Message::Text(text))) => {
                        let request = serde_json::from_str::<Request>(&text).map_err(|e| e.to_string())?;
                        let id = request.id();
                        if let Err(message) = admit(&session, &backend, store, Some(plugin), request) {
                            send(socket,json!({"type":"response","id":id,"result":{"Err":message}})).await?;
                        }
                    }
                    _ => return Err("Invalid Runner database request".into()),
                }
            }
        }
    }

    pub(crate) async fn relay(
        self: &Arc<Self>,
        plugin: &str,
        build: &str,
        mut wire: Value,
    ) -> Result<Value, String> {
        let after = wire
            .as_object_mut()
            .and_then(|object| object.remove("after"));
        let request: Request = serde_json::from_value(wire).map_err(|e| e.to_string())?;
        if matches!(request, Request::Unsubscribe { .. })
            || (after.is_some() && !matches!(request, Request::Subscribe { .. }))
        {
            return Err("Invalid Runner relay request".into());
        }
        let scope = self.scope(plugin)?;
        let store = self.store(plugin, build)?;
        let backend = store.server(self, plugin).await?;
        let mut session = self.session(&backend).await?;
        let mut previews = Previews::new(store, &backend, plugin);
        admit(&session, &backend, store, None, request)?;
        // One cancellable machine RPC yields the first changed result. A new
        // subscription runs initially, closing gaps between successive RPCs.
        loop {
            let event = tokio::select! {
                () = scope.cancelled() => return Err("Runner binding expired".into()),
                event = self.event(&mut session) => previews.check(event?).await?,
                _ = previews.failures.changed() => {
                    // This relay owns only one live subscription.
                    let Some(event) = previews.rejections().await?.pop() else { continue; };
                    event
                }
            };
            let wire = json!(event);
            if after.as_ref().and_then(Value::as_str)
                != Some(server::machine_wire::result_hash(&wire["result"]).as_str())
            {
                return Ok(wire);
            }
        }
    }

    fn store(&self, plugin: &str, hash: &str) -> Result<&Arc<Store>, String> {
        self.stores
            .get(plugin)
            .filter(|s| s.build == hash)
            .ok_or_else(|| "Runner database missing or stale".into())
    }

    async fn session(&self, backend: &Server) -> Result<Session, String> {
        backend
            .connect_runner(self.auth.clone(), self.revoked.clone())
            .await
            .map_err(|e| e.to_string())
    }

    async fn event(&self, session: &mut Session) -> Result<Event, String> {
        tokio::select! {
            biased;
            () = self.revoked.cancelled() => Err("Runner binding expired".into()),
            event = session.recv() => event.map_err(|e| e.to_string())?.ok_or("Runner database closed".into()),
        }
    }

    pub(crate) fn owns_operation(&self, frame: &Value) -> bool {
        if frame["name"] == "runner.flush" {
            return true;
        }
        if frame["name"] != "plugin.call" {
            return false;
        }
        if frame["payload"]["kind"] == "action" {
            return false;
        }
        if frame["payload"]["placement"] == "runner" {
            return true;
        }
        frame["payload"]["name"]
            .as_str()
            .and_then(|n| n.split_once('/'))
            .is_some_and(|(plugin, name)| {
                self.stores
                    .get(plugin)
                    .is_some_and(|s| s.functions.iter().any(|f| f == name))
            })
    }

    pub(crate) async fn operation(
        self: &Arc<Self>,
        action: &Artifact,
        frame: &Value,
        scope: &str,
    ) -> Result<Value, String> {
        self.check(action)?;
        let plugin = &action.id;
        let store = self
            .stores
            .get(plugin)
            .ok_or("Runner database unavailable")?;
        let server = store.server(self, plugin).await?;
        if frame["name"] == "runner.flush" {
            tokio::select! {
                biased;
                () = self.revoked.cancelled() => return Err("Runner binding expired".into()),
                result = store.flush(&server, scope) => result?,
            }
            return Ok(json!({"value":null}));
        }
        let payload = &frame["payload"];
        let name = payload["name"]
            .as_str()
            .and_then(|s| s.split_once('/'))
            .filter(|(owner, name)| {
                *owner == plugin
                    && payload.get("on").is_none()
                    && store.functions.iter().any(|function| function == *name)
            })
            .map(|(_, name)| name)
            .ok_or("An action may only access its own Runner store")?;
        let mutation = match payload["kind"].as_str() {
            Some("mutation") => true,
            Some("query") => false,
            _ => return Err("Expected Runner query or mutation".into()),
        };
        let mut session = self.session(&server).await?;
        session
            .sender()
            .runner_transaction(
                plugin,
                name,
                payload["args"].clone(),
                mutation,
                scope.into(),
            )
            .map_err(|e| e.to_string())?;
        if mutation {
            store.dirty.notify_one();
        }
        match self.event(&mut session).await? {
            Event::Response {
                result: Ok(value), ..
            } => Ok(json!({"value":value})),
            Event::Response {
                result: Err(message),
                error,
                ..
            } => {
                let error = error.map_or_else(|| json!(message), |details| json!(details));
                Ok(json!({"error":error}))
            }
            _ => Err("Unexpected Runner transaction response".into()),
        }
    }
}

fn admit(
    session: &Session,
    backend: &Server,
    store: &Store,
    qualifier: Option<&str>,
    mut request: Request,
) -> Result<(), String> {
    let mutation = matches!(request, Request::Mutation { .. });
    match &mut request {
        Request::Query { name, .. }
        | Request::Mutation { name, .. }
        | Request::Subscribe { name, .. } => {
            if let Some(plugin) = qualifier {
                let (owner, local) = name
                    .split_once('/')
                    .ok_or("Expected a qualified Runner function")?;
                if owner != plugin {
                    return Err("Runner plugin mismatch".into());
                }
                *name = local.to_owned();
            }
            if !backend
                .functions()
                .iter()
                .any(|f| f["name"].as_str() == Some(name.as_str()))
                || !store.functions.contains(name)
                || name.starts_with("tokamaq:")
                || name.starts_with("auth:")
            {
                return Err("Not a public Runner function".into());
            }
        }
        Request::Unsubscribe { .. } => {}
        _ => return Err("Unsupported Runner database operation".into()),
    }
    session
        .sender()
        .request(request)
        .map_err(|e| e.to_string())?;
    // The publication read and the mutation share the server's ordered
    // command lane. Notify on admission even if the caller drops the reply.
    if mutation {
        store.dirty.notify_one();
    }
    Ok(())
}
