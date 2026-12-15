//! Personal-device relay. The coordinator authorizes the target, then releases
//! its command loop while the authenticated machine executes a request. Results
//! re-enter the same ordered session queue as ordinary subscriptions.
use super::*;
use crate::{
    actions::database_link::{self, DatabaseLink},
    identity::AuthContext,
    machine_wire,
    protocol::RunnerDbKind,
};
use serde_json::json;
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

#[cfg(test)]
#[path = "../../tests/internal/runner_relay.rs"]
mod tests;

pub(super) struct Pending {
    id: Arc<()>,
    link: DatabaseLink,
    lease: CancellationToken,
    _job: AbortOnDropHandle<()>,
}

pub(crate) struct Delivery {
    session: u64,
    request: u64,
    id: Arc<()>,
    event: Event,
}

struct Relay {
    commands: mpsc::WeakSender<Command>,
    session: u64,
    request: u64,
    id: Arc<()>,
    link: DatabaseLink,
    lease: CancellationToken,
    revoked: CancellationToken,
    plugin: String,
    build: String,
}

impl Coordinator {
    pub(super) fn runner_binding(
        &self,
        session: u64,
        auth: &AuthContext,
        expected: Option<FunctionKind>,
        args: &Json,
    ) -> Result<Json, &'static str> {
        let client = self.sessions.get(&session).ok_or("Session closed")?;
        if expected != Some(FunctionKind::Query)
            || client.auth.revoked.is_cancelled()
            || !auth.is_person()
        {
            return Err("A signed-in session is required for a Runner binding");
        }
        let plugin = args["plugin"].as_str().ok_or("Missing plugin id")?;
        let loaded = self.plugins.as_ref().ok_or("Plugin catalog unavailable")?;
        if !loaded.catalog.plugins.contains_key(plugin) {
            return Err("Unknown plugin");
        }
        let proof = if auth.is_on_this_machine() && client.auth.local_continuations {
            String::new()
        } else {
            self.runner
                .database_link(auth, &auth.device.id)?
                .proof(&self.plugins, auth)?
        };
        let machine_wire::Request::Grants {
            actions, builds, ..
        } = database_link::grants(Some(loaded), auth.clone(), String::new())
        else {
            unreachable!()
        };
        let actions: Vec<_> = actions
            .into_keys()
            .filter(|name| {
                name.split_once('/')
                    .is_some_and(|(owner, _)| owner == plugin)
            })
            .collect();
        if actions.is_empty() && !builds.contains_key(plugin) {
            return Err("Plugin has no direct Runner capabilities");
        }
        Ok(json!({
            "auth": auth,
            "plugin": plugin,
            "build": builds.get(plugin),
            "actions": actions,
            "proof": proof,
        }))
    }

    pub(super) fn start_runner(
        &mut self,
        session: u64,
        id: u64,
        kind: RunnerDbKind,
        name: String,
        args: Json,
        on: &str,
    ) -> Result<(), &'static str> {
        let client = self.sessions.get_mut(&session).ok_or("Session closed")?;
        if client.auth.revoked.is_cancelled() {
            return Err("Session has been revoked");
        }
        if client.relays.contains_key(&id) || client.subscriptions.contains_key(&id) {
            return Err("Runner request ID already in use");
        }
        if client.relays.len() + client.subscriptions.len() >= SUBSCRIPTIONS {
            return Err("Runner request capacity exceeded");
        }
        let caller = client.auth.caller.read().expect("auth lock").clone();
        let link = self.runner.database_link(&caller, on)?;
        let lease = link.lease(&self.plugins, &caller.user)?;
        let (plugin, local_name) = name.split_once('/').ok_or("Unknown Runner function")?;
        let manifest = self
            .plugins
            .as_ref()
            .and_then(|loaded| loaded.catalog.plugins.get(plugin))
            .map(|artifact| &artifact.manifest)
            .filter(|m| m.public_runner_functions.contains(local_name))
            .ok_or("Unknown Runner function")?;
        let build = manifest
            .entries
            .runner_db
            .as_ref()
            .and_then(|entry| manifest.hashes.get(&entry.code))
            .ok_or("Missing Runner database build")?;
        let token = Arc::new(());
        let relay = Relay {
            commands: self.commands.clone(),
            session,
            request: id,
            id: token.clone(),
            link: link.clone(),
            lease: lease.clone(),
            revoked: client.auth.revoked.clone(),
            plugin: plugin.to_owned(),
            build: build.clone(),
        };
        let request = json!({"type":kind, "id":id, "name":local_name, "args":args});
        let job = tokio::spawn(relay.run(request, kind == RunnerDbKind::Subscribe));
        client.relays.insert(
            id,
            Pending {
                id: token,
                link,
                lease,
                _job: AbortOnDropHandle::new(job),
            },
        );
        Ok(())
    }

    pub(super) fn deliver_runner(&mut self, delivery: Delivery) {
        let Delivery {
            session,
            request,
            id,
            mut event,
        } = delivery;
        let Some(client) = self.sessions.get_mut(&session) else {
            return;
        };
        let Some(pending) = client.relays.get(&request) else {
            return;
        };
        // A cancelled subscription and its replacement can have the same ID.
        if !Arc::ptr_eq(&id, &pending.id) {
            return;
        }
        if client.auth.revoked.is_cancelled()
            || pending.lease.is_cancelled()
            || pending
                .link
                .lease(
                    &self.plugins,
                    &client.auth.caller.read().expect("auth lock").user,
                )
                .is_err()
        {
            event = Event::response(request, Err("Runner binding lost".into()));
        }
        if matches!(event, Event::Response { .. }) {
            client.relays.remove(&request);
        }
        self.emit(session, event);
    }
}

impl Relay {
    async fn run(self, mut request: Json, subscribe: bool) {
        loop {
            let event = match self.next(&request, subscribe).await {
                Ok(event) => event,
                Err(error) => Event::response(self.request, Err(error)),
            };
            let next = if let Event::Subscription { result, .. } = &event {
                Some(Json::String(machine_wire::result_hash(&json!(result))))
            } else {
                None
            };
            let Some(commands) = self.commands.upgrade() else {
                return;
            };
            let delivery = Delivery {
                session: self.session,
                request: self.request,
                id: self.id.clone(),
                event,
            };
            if commands
                .send(Command::RunnerEvent(Box::new(delivery)))
                .await
                .is_err()
            {
                return;
            }
            let Some(after) = next else {
                return;
            };
            // Ask the remote Runner for a snapshot only once it differs. Its
            // initial read also catches changes during this response's transit.
            request["after"] = after;
        }
    }

    async fn next(&self, request: &Json, subscribe: bool) -> Result<Event, CallError> {
        let peer = &self.link.peer;
        let packet = machine_wire::Request::Database {
            plugin: self.plugin.clone(),
            build: self.build.clone(),
            request: request.clone(),
        };
        // Avoid disconnecting a whole machine over one oversized envelope.
        if serde_json::to_vec(&packet)
            .map_or(true, |v| v.len() + 128 > engine::MAX_WIRE_MESSAGE_BYTES)
        {
            return Err("Runner database request exceeds the message limit".into());
        }
        let value = tokio::select! {
            biased;
            () = self.revoked.cancelled() => return Err("Session has been revoked".into()),
            () = self.lease.cancelled() => return Err("Runner binding lost".into()),
            reply = peer.call(peer.next_id(), packet) => reply.map_err(engine::CallError::from)?,
        };
        let event: Event = serde_json::from_value(value).map_err(|_| "Invalid Runner response")?;
        // Never allow a remote peer to inject control events or redirect data to
        // a different subscription on this session.
        match &event {
            Event::Response { id, result, .. }
                if *id == self.request && (!subscribe || result.is_err()) =>
            {
                Ok(event)
            }
            Event::Subscription { id, result, .. }
                if *id == self.request
                    && subscribe
                    && request["after"].as_str()
                        != Some(machine_wire::result_hash(&json!(result)).as_str()) =>
            {
                Ok(event)
            }
            _ => Err("Invalid Runner response".into()),
        }
    }
}
