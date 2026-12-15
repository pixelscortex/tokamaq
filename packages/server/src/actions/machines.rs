use super::caller_grants::{self, Grants};
use super::{MachineFailure, RunnerConnection, RunnerDispatch};
use crate::identity::{AuthContext, LOCAL_DEVICE_ID};
use crate::identity::{CallNote, Identities};
use engine::OpRegistry;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(crate) struct Machines {
    connections: Mutex<HashMap<String, Machine>>,
    identities: OnceLock<Arc<Identities>>,
    grants: Grants,
    plugins: Mutex<Option<Arc<super::Loaded>>>,
    url: OnceLock<Option<String>>,
    desktop_runner: OnceLock<bool>,
    changed: tokio::sync::watch::Sender<()>,
}

struct Machine {
    owner: Owner,
    connection: RunnerConnection,
    stop: CancellationToken,
    revoked: CancellationToken,
}

pub(crate) enum Owner {
    Embedded,
    Person(String),
    Plugin(String),
}

pub(crate) enum Selection {
    Attached(RunnerDispatch),
    Connected(RunnerConnection),
    Absent,
}

impl Machines {
    pub fn attach(&self, dispatch: RunnerDispatch) -> bool {
        let mut machines = self.connections.lock().expect("machine registry");
        let Entry::Vacant(slot) = machines.entry(LOCAL_DEVICE_ID.to_owned()) else {
            return false;
        };
        slot.insert(Machine {
            owner: Owner::Embedded,
            connection: RunnerConnection {
                dispatch,
                stage_plans: true,
                database: None,
            },
            stop: CancellationToken::new(),
            revoked: CancellationToken::new(),
        });
        true
    }

    pub fn configure(
        &self,
        identities: Arc<Identities>,
        url: Option<String>,
        desktop_runner: bool,
    ) -> std::io::Result<()> {
        let plugins = self.plugins.lock().expect("machine plugins");
        revoke_removed(&identities, plugins.as_deref())?;
        let _ = self.identities.set(identities);
        let _ = self.url.set(url);
        let _ = self.desktop_runner.set(desktop_runner);
        Ok(())
    }

    pub fn update_plugins(&self, next: Option<Arc<super::Loaded>>) -> std::io::Result<()> {
        let mut plugins = self.plugins.lock().expect("machine plugins");
        if let Some(identities) = self.identities.get() {
            revoke_removed(identities, next.as_deref())?;
        }
        self.grants.retain_current(next.as_deref());
        *plugins = next;
        if let Some(identities) = self.identities.get() {
            identities.device_changes.send_replace(());
        }
        Ok(())
    }

    pub(crate) fn generation(&self) -> Option<Arc<super::Loaded>> {
        self.plugins.lock().expect("machine plugins").clone()
    }

    /// Runner stores are personal. Named plugin machines are deliberately not
    /// covered by the more permissive routing rules for plugin-owned actions.
    pub(crate) fn database_link(
        &self,
        caller: &AuthContext,
        target: &str,
    ) -> Result<super::database_link::DatabaseLink, &'static str> {
        if !caller.is_person()
            || !self
                .identities
                .get()
                .is_some_and(|ids| ids.owns_machine(&caller.user.id, target))
        {
            return Err("machineForbidden");
        }
        let machines = self.connections.lock().expect("machine registry");
        let machine = machines
            .get(target)
            .filter(|m| !m.stop.is_cancelled() && !m.revoked.is_cancelled())
            .ok_or("machineOffline")?;
        if !matches!(&machine.owner, Owner::Person(user) if *user == caller.user.id) {
            return Err("machineForbidden");
        }
        machine
            .connection
            .database
            .clone()
            .ok_or("runnerDatabaseUnavailable")
    }

    pub(crate) fn caller_grant(
        &self,
        artifact: &Arc<crate::plugins::Artifact>,
        note: &CallNote,
        operation: &str,
        payload: &Value,
    ) -> Result<Value, String> {
        // Hosted actions need a configured HTTPS origin. A remote Runner still
        // cannot mint directly (checked at the transport boundary).
        if operation == "callerGrant.mint"
            && self.desktop_runner.get() != Some(&true)
            && !self
                .url
                .get()
                .and_then(Option::as_deref)
                .is_some_and(|url| url.starts_with("https://"))
        {
            return Err(caller_grants::CONNECTED_RUNNER_ERROR.into());
        }
        // A delegated HTTP action may close its own grant, never mint a new one.
        let auth = caller_grants::person(note)
            .or_else(|| {
                note.auth.as_ref().filter(|auth| {
                    operation == "callerGrant.revoke" && auth.is_person() && note.is_http()
                })
            })
            .filter(|_| {
                !note
                    .session_revoked
                    .as_ref()
                    .is_some_and(CancellationToken::is_cancelled)
            })
            .ok_or("Caller grants require an active signed-in caller")?;
        let plugins = self.plugins.lock().expect("machine plugins");
        let credentials = self
            .identities
            .get()
            .and_then(|identities| identities.caller_grant_credentials(auth))
            .ok_or("Caller grants require an active signed-in caller")?;
        if !is_current(plugins.as_deref(), artifact) {
            return Err("Caller grants require an active plugin build".into());
        }
        let permission = crate::plugins::CALLER_GRANT_PERMISSION;
        plugins
            .as_ref()
            .ok_or("Plugin catalog unavailable")?
            .require_permission(&artifact.manifest.plugin.id, permission)?;
        if operation == "callerGrant.mint" {
            self.grants.mint(artifact, note, credentials, payload)
        } else {
            let revoked = self.grants.revoke(artifact, note, payload);
            if note.is_http() && !revoked {
                return Err("Caller grants require an active signed-in caller".into());
            }
            Ok(json!(revoked))
        }
    }

    pub(crate) fn resolve_caller_grant(
        &self,
        artifact: &Arc<crate::plugins::Artifact>,
        digest: &[u8; 32],
    ) -> Option<CallNote> {
        self.grants.resolve(artifact, digest)
    }

    pub fn snapshots(&self, identities: &Identities) -> Vec<Value> {
        let plugins = self.plugins.lock().expect("machine plugins");
        identities.plugin_machine_snapshots(|id| {
            let plugin = &plugins.as_ref()?.catalog.plugins.get(id)?.manifest.plugin;
            Some(plugin.name.clone().unwrap_or_else(|| id.to_owned()))
        })
    }

    pub fn connect(
        &self,
        id: &str,
        owner: Owner,
        connection: RunnerConnection,
        stop: CancellationToken,
        revoked: CancellationToken,
    ) -> Option<Connection<'_>> {
        let mut machines = self.connections.lock().expect("machine registry");
        if revoked.is_cancelled() {
            return None;
        }
        if let Some(old) = machines.insert(
            id.to_owned(),
            Machine {
                owner,
                connection,
                stop: stop.clone(),
                revoked,
            },
        ) {
            old.stop.cancel();
        }
        self.changed.send_replace(());

        Some(Connection {
            machines: self,
            device: id.to_owned(),
            stop,
        })
    }

    pub fn named(
        &self,
        id: &str,
        plugin: &str,
        note: &CallNote,
        server: bool,
    ) -> Result<RunnerConnection, MachineFailure> {
        let identities = self.identities.get().ok_or(MachineFailure::Forbidden)?;
        let user = member(note);
        let plugin_owned = id.starts_with("machine:");
        let allowed = if plugin_owned {
            identities.plugin_machine_allowed(plugin, id, user, server)
        } else {
            user.is_some_and(|user| identities.owns_machine(user, id))
        };
        if !allowed {
            return Err(MachineFailure::Forbidden);
        }

        let machines = self.connections.lock().expect("machine registry");
        let machine = machines
            .get(id)
            .filter(|machine| !machine.revoked.is_cancelled());
        match machine {
            Some(Machine {
                owner: Owner::Plugin(owner),
                connection,
                ..
            }) if owner == plugin => Ok(connection.clone()),
            Some(Machine {
                owner: Owner::Person(owner),
                connection,
                ..
            }) if Some(owner.as_str()) == user => Ok(connection.clone()),
            _ => Err(MachineFailure::Offline),
        }
    }

    pub(crate) fn register_list(
        self: &Arc<Self>,
        ops: &mut OpRegistry,
        plugin: String,
        note: &CallNote,
    ) -> Result<(), engine::Error> {
        let machines = self.clone();
        let user = member(note).map(str::to_owned);
        ops.register_async("machines.list", move |_| {
            let entries = machines.list(&plugin, user.as_deref(), false);
            async move { Ok(entries) }
        })
    }

    pub(crate) fn list(&self, plugin: &str, user: Option<&str>, all: bool) -> Value {
        let Some(identities) = self.identities.get() else {
            return json!([]);
        };
        let mut entries = identities.plugin_machine_entries(plugin, user, all);
        if let Some(user) = user {
            entries.extend(identities.personal_machines(user));
        }
        let connections = self.connections.lock().expect("machine registry");
        for entry in &mut entries {
            entry["online"] = json!(
                entry["id"]
                    .as_str()
                    .and_then(|id| connections.get(id))
                    .is_some_and(|machine| !machine.revoked.is_cancelled())
            );
        }
        Value::Array(entries)
    }

    pub(crate) fn public_url(&self) -> Option<&str> {
        self.url.get().and_then(Option::as_deref)
    }

    pub(super) fn register_management(
        self: &Arc<Self>,
        ops: &mut OpRegistry,
        plugin: String,
        note: CallNote,
    ) -> Result<(), engine::Error> {
        let url = self.public_url().map(str::to_owned);
        ops.register_call("server.url", move |_| {
            let url = url.clone();
            async move { Ok(json!(url)) }
        })?;

        let machines = self.clone();
        let owner = plugin.clone();
        ops.register_call("machines.listAll", move |_| {
            let entries = machines.list(&owner, None, true);
            async move { Ok(entries) }
        })?;

        let machines = self.clone();
        let owner = plugin.clone();
        ops.register_call("machines.create", move |payload| {
            let (machines, owner) = (machines.clone(), owner.clone());
            async move {
                let (label, member) = creation_args(&payload)?;
                Ok(
                    tokio::task::spawn_blocking(move || machines.create(&owner, &label, member))
                        .await
                        .map_err(|error| error.to_string())??,
                )
            }
        })?;

        let machines = self.clone();
        let owner = plugin.clone();
        ops.register_call("machines.remove", move |payload| {
            let (machines, owner) = (machines.clone(), owner.clone());
            async move {
                let id = machine_id(&payload)?.to_owned();
                let removed = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                    let identities = machines
                        .identities
                        .get()
                        .ok_or("Machine storage unavailable")?;
                    let removed = identities.remove_plugin_machine(&owner, &id)?;
                    Ok(removed)
                })
                .await
                .map_err(|error| error.to_string())??;
                Ok(if removed {
                    Value::Null
                } else {
                    MachineFailure::Forbidden.value()
                })
            }
        })?;

        let machines = self.clone();
        ops.register_call("machines.waitOnline", move |payload| {
            let (machines, plugin, note) = (machines.clone(), plugin.clone(), note.clone());
            async move {
                let id = machine_id(&payload)?;
                let ms = payload
                    .get("timeoutMs")
                    .map(|value| value.as_u64().ok_or("Invalid machine timeout"))
                    .transpose()?;
                Ok(machines
                    .wait_online(
                        id,
                        &plugin,
                        &note,
                        Duration::from_millis(ms.unwrap_or(30_000).min(120_000)),
                    )
                    .await)
            }
        })
    }

    fn create(&self, owner: &str, label: &str, member: Option<String>) -> Result<Value, String> {
        let plugins = self.plugins.lock().expect("machine plugins");
        if !plugins
            .as_ref()
            .is_some_and(|current| current.catalog.plugins.contains_key(owner))
        {
            return Ok(MachineFailure::Forbidden.value());
        }
        self.identities
            .get()
            .ok_or("Machine storage unavailable")?
            .create_plugin_machine(owner, label, member)
    }

    async fn wait_online(&self, id: &str, plugin: &str, note: &CallNote, limit: Duration) -> Value {
        let Some(identities) = self.identities.get() else {
            return MachineFailure::Forbidden.value();
        };
        let mut changes = self.changed.subscribe();
        let mut credentials = identities.device_updates();
        let wait = async {
            loop {
                match self.named(id, plugin, note, true) {
                    Ok(_) => return Value::Null,
                    Err(MachineFailure::Offline) => {}
                    Err(error) => return error.value(),
                }
                tokio::select! {
                    _ = changes.changed() => {}
                    _ = credentials.changed() => {}
                }
            }
        };
        tokio::time::timeout(limit, wait)
            .await
            .unwrap_or_else(|_| MachineFailure::Offline.value())
    }

    pub fn select(&self, auth: &AuthContext, continuation: bool) -> Selection {
        let machines = self.connections.lock().expect("machine registry");
        let Some(machine) = machines.get(&auth.device.id) else {
            return Selection::Absent;
        };
        match &machine.owner {
            Owner::Embedded if auth.is_on_this_machine() && !continuation => {
                Selection::Attached(machine.connection.dispatch.clone())
            }
            Owner::Person(id) if id == &auth.user.id && !machine.revoked.is_cancelled() => {
                Selection::Connected(machine.connection.clone())
            }
            _ => Selection::Absent,
        }
    }
}

pub(crate) struct Connection<'a> {
    machines: &'a Machines,
    device: String,
    stop: CancellationToken,
}

impl Drop for Connection<'_> {
    fn drop(&mut self) {
        let mut machines = self.machines.connections.lock().expect("machine registry");
        // Replacement cancels this token while holding the same lock.
        if let Entry::Occupied(slot) = machines.entry(self.device.clone())
            && !self.stop.is_cancelled()
        {
            slot.remove();
            self.machines.changed.send_replace(());
        }
    }
}

fn machine_id(payload: &Value) -> Result<&str, &'static str> {
    payload["id"].as_str().ok_or("Missing machine id")
}

fn member(note: &CallNote) -> Option<&str> {
    note.auth
        .as_ref()
        .filter(|auth| auth.is_person())
        .map(|auth| auth.user.id.as_str())
}

fn creation_args(payload: &Value) -> Result<(String, Option<String>), String> {
    let name = payload["name"].as_str().ok_or("Missing machine name")?;
    let member = payload
        .get("member")
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or("Invalid machine member")
        })
        .transpose()?;
    Ok((name.to_owned(), member))
}

fn is_current(loaded: Option<&super::Loaded>, artifact: &Arc<crate::plugins::Artifact>) -> bool {
    loaded
        .and_then(|loaded| loaded.catalog.plugins.get(&artifact.manifest.plugin.id))
        .is_some_and(|current| Arc::ptr_eq(current, artifact))
}

fn revoke_removed(identities: &Identities, loaded: Option<&super::Loaded>) -> std::io::Result<()> {
    if let Some(loaded) = loaded
        && !loaded.catalog.removed_plugins.is_empty()
    {
        identities.revoke_plugin_machines(|id, _| {
            loaded
                .catalog
                .removed_plugins
                .iter()
                .any(|removed| removed == id)
        })?;
    }
    Ok(())
}
