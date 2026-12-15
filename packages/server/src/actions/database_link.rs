//! An authenticated device connection, not a caller-supplied machine ID, owns
//! the Runner grants. Rotate the proof on each reload without cancelling
//! unchanged actions; a change of identity retires every lease.
use super::{Loaded, RunnerHookPlan, point_targets, runner_hashes, unavailable_hook};
use crate::{
    Server,
    identity::{AuthContext, Identities, User},
    machine_wire::{Peer, Request},
    protocol::ActionTarget,
    service::FunctionKind,
};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio_util::sync::{CancellationToken, DropGuard};

pub(crate) fn grants(loaded: Option<&Loaded>, auth: AuthContext, proof: String) -> Request {
    let mut builds = BTreeMap::new();
    let mut functions = BTreeMap::new();
    let mut actions = BTreeMap::new();
    let mut revisions = BTreeMap::new();
    let mut hook_plans = BTreeMap::new();
    let mut nested = BTreeMap::new();
    let mut local_builds = BTreeMap::new();
    let mut local_entries = BTreeMap::new();
    if let Some(loaded) = loaded {
        for (id, plugin) in &loaded.catalog.plugins {
            let manifest = &plugin.manifest;
            if manifest.entries.runner_db.is_some() || manifest.entries.local.is_some() {
                revisions.insert(id.clone(), plugin.runner_revision());
            }
            if let Some(entry) = &manifest.entries.runner_db
                && let Some(hash) = manifest.hashes.get(&entry.code)
            {
                builds.insert(id.clone(), hash.clone());
                functions.insert(
                    id.clone(),
                    manifest.runner_functions.iter().cloned().collect(),
                );
            }
            if let Some((entry, code)) = runner_hashes(manifest) {
                local_builds.insert(id.clone(), code.to_owned());
                local_entries.insert(id.clone(), entry.to_owned());
            }
        }
        // Only a verified native owner can run a complete hook plan. A
        // window never chooses the plan or calls a stage as a public action.
        for name in loaded.targets.keys() {
            if runner_build(loaded, name).is_some()
                && let Some(plan) = RunnerHookPlan::load(loaded, name)
            {
                if auth.user.role != crate::identity::Role::Owner {
                    continue;
                }
                hook_plans.insert(name.clone(), serde_json::json!(plan));
            }
            if let Some(code) = direct_build(loaded, name) {
                actions.insert(name.clone(), code.to_owned());
            }
        }
        // Private call edges stay on the owner's native machine.
        if (!proof.is_empty() || auth.is_on_this_machine())
            && auth.user.role == crate::identity::Role::Owner
        {
            for caller in local_builds.keys() {
                nested.insert(caller.clone(), nested_routes(loaded, caller));
            }
        }
    }
    Request::Grants {
        auth: Box::new(auth),
        proof,
        builds,
        functions,
        actions,
        revisions,
        hook_plans,
        nested,
        local_builds,
        local_entries,
    }
}

fn nested_routes(loaded: &Loaded, caller: &str) -> BTreeMap<String, ActionTarget> {
    let mut routes = BTreeMap::new();
    for (name, target) in &loaded.targets {
        if target.kind != FunctionKind::Action || loaded.action_target(caller, name, None).is_err()
        {
            continue;
        }
        if target.on == ActionTarget::Server || runner_build(loaded, name).is_some() {
            routes.insert(name.clone(), target.on.clone());
        }
    }
    routes
}

pub(crate) fn nested_build<'a>(loaded: &'a Loaded, parent: &str, name: &str) -> Option<&'a str> {
    let (caller, _) = parent.split_once('/')?;
    if let Some((owner, hook)) = name.split_once("/@hook/") {
        // A provider gains its own action scope only as a registered stage
        // of the immediate parent or one of its declared points.
        let registered = std::iter::once(parent.to_owned())
            .chain(point_targets(loaded, parent).map(|(_, target)| target))
            .filter_map(|target| loaded.hooks.get(&target))
            .any(|hooks| hooks.iter().any(|h| h.owner == owner && h.name == hook));
        if !registered {
            return None;
        }
        return Some(runner_hashes(&loaded.catalog.plugins.get(owner)?.manifest)?.1);
    }
    loaded.action_target(caller, name, None).ok()?;
    runner_build(loaded, name)
}

pub(crate) fn direct_build<'a>(loaded: &'a Loaded, name: &str) -> Option<&'a str> {
    if !loaded.window_callable(loaded.targets.get(name)?) {
        return None;
    }
    runner_build(loaded, name)
}

fn runner_build<'a>(loaded: &'a Loaded, name: &str) -> Option<&'a str> {
    let target = loaded.targets.get(name)?;
    let manifest = &loaded.catalog.plugins[&target.owner].manifest;
    if target.kind != FunctionKind::Action
        || target.on != ActionTarget::Caller
        || manifest.format_version != 2
        || unavailable_hook(loaded, name, |owner, _| {
            runner_hashes(&loaded.catalog.plugins[owner].manifest).is_some()
        })
        .is_some()
    {
        return None;
    }
    Some(runner_hashes(manifest)?.1)
}

#[derive(Clone)]
pub(crate) struct DatabaseLink {
    pub peer: Peer,
    caller: AuthContext,
    replaced: CancellationToken,
    revoked: CancellationToken,
    ready: Arc<Mutex<Option<Ready>>>,
    installed: Arc<tokio::sync::Notify>,
}

struct Ready {
    auth: AuthContext,
    generation: Option<Weak<Loaded>>,
    proof: String,
    lease: CancellationToken,
    actions: BTreeMap<String, ActionLease>,
    _invalidate: DropGuard,
}

struct ActionLease {
    revision: String,
    token: CancellationToken,
    _invalidate: DropGuard,
}

fn action_leases(
    request: &Request,
    mut old: BTreeMap<String, ActionLease>,
) -> BTreeMap<String, ActionLease> {
    let Request::Grants { revisions, .. } = request else {
        unreachable!("generated grants")
    };
    let mut next = BTreeMap::new();
    for (id, revision) in revisions {
        let lease = old
            .remove(id)
            .filter(|l| &l.revision == revision)
            .unwrap_or_else(|| {
                let token = CancellationToken::new();
                ActionLease {
                    revision: revision.clone(),
                    token: token.clone(),
                    _invalidate: token.drop_guard(),
                }
            });
        next.insert(id.clone(), lease);
    }
    next
}

impl Ready {
    fn matches(&self, generation: &Option<Arc<Loaded>>) -> bool {
        match (&self.generation, generation) {
            (Some(old), Some(active)) => old.ptr_eq(&Arc::downgrade(active)),
            (None, None) => true,
            _ => false,
        }
    }
}

impl DatabaseLink {
    pub fn new(
        peer: Peer,
        caller: AuthContext,
        replaced: CancellationToken,
        revoked: CancellationToken,
    ) -> Self {
        Self {
            peer,
            caller,
            replaced,
            revoked,
            ready: Arc::default(),
            installed: Arc::default(),
        }
    }

    /// Keep a lease only after this exact build set was acknowledged. The
    /// identity watch covers profile/role updates and plugin generation swaps.
    pub async fn maintain(&self, server: &Server, identities: &Identities) {
        let mut changes = identities.device_updates();
        loop {
            changes.borrow_and_update();
            let Some((auth, _)) = identities.active_caller(&self.caller) else {
                return;
            };
            let generation = server.machines().generation();
            let refresh = {
                let mut ready = self.ready.lock().expect("database binding");
                if ready
                    .as_ref()
                    .is_some_and(|r| r.auth == auth && r.matches(&generation))
                {
                    None
                } else {
                    Some(
                        ready
                            .take()
                            .filter(|r| r.auth == auth)
                            .map(|r| r.actions)
                            .unwrap_or_default(),
                    )
                }
            };
            if let Some(previous) = refresh {
                let proof = uuid::Uuid::new_v4().to_string();
                let request = grants(generation.as_deref(), auth.clone(), proof.clone());
                let actions = action_leases(&request, previous);
                let ack = self.peer.call(self.peer.next_id(), request);
                if !matches!(
                    tokio::time::timeout(Duration::from_secs(10), ack).await,
                    Ok(Ok(serde_json::Value::Null))
                ) {
                    return;
                }
                let lease = CancellationToken::new();
                *self.ready.lock().expect("database binding") = Some(Ready {
                    auth,
                    generation: generation.as_ref().map(Arc::downgrade),
                    proof,
                    actions,
                    lease: lease.clone(),
                    _invalidate: lease.drop_guard(),
                });
                self.installed.notify_waiters();
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    }

    fn authorize<T>(
        &self,
        generation: &Option<Arc<Loaded>>,
        get: impl FnOnce(&Ready) -> T,
    ) -> Result<T, &'static str> {
        if self.replaced.is_cancelled()
            || self.revoked.is_cancelled()
            || self.peer.stop().is_cancelled()
        {
            return Err("machineOffline");
        }
        self.ready
            .lock()
            .expect("database binding")
            .as_ref()
            .filter(|ready| ready.matches(generation))
            .map(get)
            .ok_or("runnerBindingUnavailable")
    }

    pub fn current(&self, generation: &Option<Arc<Loaded>>) -> Result<AuthContext, &'static str> {
        self.authorize(generation, |ready| ready.auth.clone())
    }

    pub fn acknowledged(&self) -> bool {
        self.ready.lock().expect("database binding").is_some()
    }

    /// An admitted local turn can request a workspace operation concurrently
    /// with the native side writing its grant acknowledgement on reconnect.
    pub async fn wait_ready(&self, server: &Server) -> Result<AuthContext, &'static str> {
        loop {
            let installed = self.installed.notified();
            // Generation may already be visible to the coordinator before
            // the device-update watcher has replaced the old ready record.
            match self.current(&server.machines().generation()) {
                Err("runnerBindingUnavailable") => {}
                other => return other,
            }
            tokio::select! {
                () = self.peer.stop().cancelled() => return Err("machineOffline"),
                () = installed => {},
            }
        }
    }

    pub fn action_lease(
        &self,
        generation: &Option<Arc<Loaded>>,
        auth: &AuthContext,
        plugin: &str,
    ) -> Result<CancellationToken, &'static str> {
        self.authorize(generation, |ready| {
            if auth != &ready.auth {
                return Err("machineForbidden");
            }
            ready
                .actions
                .get(plugin)
                .map(|l| l.token.clone())
                .ok_or("Unknown or retired direct Runner action")
        })?
    }

    pub fn lease(
        &self,
        generation: &Option<Arc<Loaded>>,
        user: &User,
    ) -> Result<CancellationToken, &'static str> {
        self.authorize(generation, |ready| {
            if &ready.auth.user == user {
                Ok(ready.lease.clone())
            } else {
                Err("machineForbidden")
            }
        })?
    }

    pub fn proof(
        &self,
        generation: &Option<Arc<Loaded>>,
        caller: &AuthContext,
    ) -> Result<String, &'static str> {
        self.authorize(generation, |ready| {
            if &ready.auth == caller {
                Ok(ready.proof.clone())
            } else {
                Err("machineForbidden")
            }
        })?
    }
}
