//! Device authority is delivered by the authenticated machine link, never
//! supplied by the window. All routes to a store share one generation and one
//! server session implementation. A reload retires only changed plugin scopes.
mod previews;
mod store;
#[cfg(test)]
mod tests;
mod transport;

use super::Artifact;
use crate::artifact::RemotePluginSource;
use server::{
    Server,
    identity::AuthContext,
    machine_wire::{Peer, Request},
};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};
use tokio::{sync::Mutex as AsyncMutex, time::Instant};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

type DirectoryLocks = Mutex<HashMap<PathBuf, Weak<AsyncMutex<()>>>>;

struct Root {
    plugins: Arc<PathBuf>,
    base: PathBuf,
    directories: DirectoryLocks,
    tasks: TaskTracker,
    stopping: CancellationToken,
}

#[derive(Clone)]
pub(crate) struct Databases {
    root: Arc<Root>,
    grants: Arc<Mutex<HashMap<Arc<str>, Arc<Grant>>>>,
}

enum Link {
    Local(Arc<Server>),
    Remote(Mutex<Remote>),
}

#[derive(Clone)]
struct Remote {
    peer: Peer,
    source: Option<RemotePluginSource>,
    proof: String,
    expires: Option<Instant>,
}

pub(crate) struct Grant {
    pub(super) auth: AuthContext,
    actions: BTreeMap<String, String>,
    revisions: BTreeMap<String, String>,
    scopes: BTreeMap<String, CancellationToken>,
    pub(super) hook_plans: BTreeMap<String, serde_json::Value>,
    pub(super) nested: BTreeMap<String, BTreeMap<String, server::protocol::ActionTarget>>,
    local_builds: BTreeMap<String, String>,
    local_entries: BTreeMap<String, String>,
    stores: BTreeMap<String, Arc<store::Store>>,
    root: Arc<Root>,
    link: Arc<Link>,
    renewed: Arc<tokio::sync::Notify>,
    pub(super) revoked: CancellationToken,
}

impl Databases {
    pub(super) fn new(
        plugins: Arc<PathBuf>,
        app_data: Arc<PathBuf>,
        stopping: CancellationToken,
    ) -> Self {
        Self {
            root: Arc::new(Root {
                plugins,
                base: app_data.join("runner-db"),
                directories: Mutex::default(),
                tasks: TaskTracker::new(),
                stopping,
            }),
            grants: Arc::default(),
        }
    }

    pub(crate) fn embedded(&self, workspace: Arc<str>, server: &Arc<Server>) {
        let grants = server.runner_grants(AuthContext::local(), String::new());
        self.install(workspace, grants, Link::Local(server.clone()))
            .expect("server generated invalid embedded grants");
    }

    pub(crate) fn remote(
        &self,
        workspace: Arc<str>,
        grants: Request,
        peer: Peer,
        source: Option<RemotePluginSource>,
    ) -> Result<(), String> {
        let Request::Grants { ref proof, .. } = grants else {
            return Err("Expected Runner grants".into());
        };
        if proof.is_empty() || peer.stop().is_cancelled() {
            return Err("Missing or expired Runner proof".into());
        }
        let remote = Remote {
            peer,
            source,
            proof: proof.clone(),
            expires: None,
        };
        self.install(workspace, grants, Link::Remote(Mutex::new(remote)))
    }

    fn install(&self, workspace: Arc<str>, request: Request, link: Link) -> Result<(), String> {
        let Request::Grants {
            auth,
            builds,
            mut functions,
            actions,
            revisions,
            hook_plans,
            nested,
            local_builds,
            local_entries,
            ..
        } = request
        else {
            return Err("Expected Runner grants".into());
        };
        let namespace = match &link {
            // The desktop server's loopback port changes on every launch.
            Link::Local(_) => "local",
            Link::Remote(_) => workspace.as_ref(),
        };
        let stores = builds
            .into_iter()
            .map(|(plugin, hash)| {
                let names = functions.remove(&plugin).unwrap_or_default();
                let store =
                    store::Store::new(&self.root, namespace, &auth.user.id, &plugin, hash, names)?;
                Ok((plugin, Arc::new(store)))
            })
            .collect::<Result<_, String>>()?;
        let mut grant = Grant {
            scopes: BTreeMap::new(),
            auth: *auth,
            actions,
            revisions,
            hook_plans,
            nested,
            local_builds,
            local_entries,
            stores,
            root: self.root.clone(),
            link: Arc::new(link),
            renewed: Arc::default(),
            revoked: self.root.stopping.child_token(),
        };
        let mut active = self.grants.lock().expect("database grants");
        if let Some(old) = active.get(&workspace) {
            if old.renew(&grant) {
                return Ok(());
            }
            if !grant.refresh(old) {
                old.revoked.cancel();
            }
        }
        for plugin in grant.revisions.keys() {
            grant
                .scopes
                .entry(plugin.clone())
                .or_insert_with(|| grant.revoked.child_token());
        }
        let grant = Arc::new(grant);
        active.insert(workspace, grant.clone());
        drop(active);
        // Existing stores can have unsent writes after an app restart. They
        // resume without waiting for a window to open or a new write to occur.
        grant.resume();
        Ok(())
    }

    pub(crate) fn current(&self, workspace: &str) -> Option<Arc<Grant>> {
        self.grants
            .lock()
            .expect("database grants")
            .get(workspace)
            .filter(|grant| !grant.revoked.is_cancelled())
            .cloned()
    }

    /// Pick the current provider catalog for a new action on an existing socket.
    /// Only refresh() shares this link, and only unchanged plugins retain their
    /// original live scope. A reconnect or a changed caller must bind again.
    pub(super) fn for_invocation(
        &self,
        workspace: &str,
        original: &Grant,
        plugin: &str,
    ) -> Result<Arc<Grant>, String> {
        let current = self
            .current(workspace)
            .filter(|next| Arc::ptr_eq(&next.link, &original.link))
            .ok_or("Runner binding expired")?;
        original.scope(plugin)?;
        current.scope(plugin)?;
        Ok(current)
    }

    pub(super) fn authorize(
        &self,
        workspace: &str,
        member: &str,
        proof: &str,
    ) -> Result<Arc<Grant>, String> {
        self.current(workspace)
            .filter(|grant| grant.auth.user.id == member && grant.accepts(proof))
            .ok_or_else(|| "Runner binding expired or unavailable".into())
    }

    /// Keep already authenticated direct sessions alive across a brief network
    /// interruption. Never extend the deadline on failed reconnect attempts.
    pub(crate) fn disconnected(&self, workspace: &str, grace: std::time::Duration) {
        let Some(grant) = self.current(workspace) else {
            return;
        };
        let deadline = Instant::now() + grace;
        {
            let Link::Remote(link) = grant.link.as_ref() else {
                return;
            };
            let mut remote = link.lock().expect("remote link");
            if remote.expires.is_some() {
                return;
            }
            remote.expires = Some(deadline);
        }
        self.root.tasks.spawn(async move {
            tokio::select! {
                () = grant.revoked.cancelled() => {},
                () = tokio::time::sleep_until(deadline) => {
                    if let Link::Remote(link) = grant.link.as_ref() {
                        let remote = link.lock().expect("remote link");
                        if remote.expires == Some(deadline) {
                            grant.revoked.cancel();
                        }
                    }
                }
            }
        });
    }

    pub(crate) fn revoke(&self, workspace: &str) {
        if let Some(grant) = self
            .grants
            .lock()
            .expect("database grants")
            .remove(workspace)
        {
            grant.revoked.cancel();
        }
    }

    pub(super) async fn close(&self) {
        self.root.stopping.cancel();
        self.grants.lock().expect("database grants").clear();
        self.root.tasks.close();
        self.root.tasks.wait().await;
    }
}

impl Grant {
    pub(super) fn embedded(&self) -> bool {
        matches!(self.link.as_ref(), Link::Local(_))
    }

    fn accepts(&self, proof: &str) -> bool {
        match self.link.as_ref() {
            Link::Local(_) => proof.is_empty(),
            Link::Remote(link) => {
                let remote = link.lock().expect("remote link");
                remote.expires.is_none()
                    && !remote.peer.stop().is_cancelled()
                    && remote.proof == proof
            }
        }
    }

    fn renew(&self, replacement: &Self) -> bool {
        let (Link::Remote(old), Link::Remote(new)) =
            (self.link.as_ref(), replacement.link.as_ref())
        else {
            return false;
        };
        let mut current = old.lock().expect("remote link");
        if current.expires.is_none_or(|time| time <= Instant::now())
            || self.revoked.is_cancelled()
            || self.auth != replacement.auth
            || self.revisions != replacement.revisions
            || self.actions != replacement.actions
            || self.hook_plans != replacement.hook_plans
            || self.nested != replacement.nested
            || self.local_builds != replacement.local_builds
            || self.local_entries != replacement.local_entries
            || self.stores.len() != replacement.stores.len()
            || !self.stores.iter().all(|(id, store)| {
                replacement
                    .stores
                    .get(id)
                    .is_some_and(|s| s.build == store.build && s.functions == store.functions)
            })
        {
            return false;
        }
        *current = new.lock().expect("new link").clone();
        self.renewed.notify_waiters();
        for store in self.stores.values() {
            store.reconnected.notify_one();
        }
        true
    }

    // A native connection may rotate its catalog and proof while an action
    // is running. Keep the original capability snapshot for admitted calls;
    // never grow its permissions or reuse it on a different device connection.
    fn refresh(&mut self, old: &Self) -> bool {
        if old.auth != self.auth || old.revoked.is_cancelled() {
            return false;
        }
        match (old.link.as_ref(), self.link.as_ref()) {
            (Link::Local(before), Link::Local(after)) if Arc::ptr_eq(before, after) => {}
            (Link::Remote(before), Link::Remote(after)) => {
                let mut before = before.lock().expect("old remote link");
                let after = after.lock().expect("new remote link");
                if before.expires.is_some() || !before.peer.same_connection(&after.peer) {
                    return false;
                }
                *before = after.clone();
            }
            _ => return false,
        }
        self.link = old.link.clone();
        self.renewed = old.renewed.clone();
        self.revoked = old.revoked.clone();
        for (plugin, scope) in &old.scopes {
            if self.same_scope(old, plugin) {
                self.scopes.insert(plugin.clone(), scope.clone());
                if let Some(store) = old.stores.get(plugin) {
                    self.stores.insert(plugin.clone(), store.clone());
                }
            } else {
                scope.cancel();
            }
        }
        true
    }

    fn same_scope(&self, old: &Self, plugin: &str) -> bool {
        let prefix = format!("{plugin}/");
        self.revisions.get(plugin) == old.revisions.get(plugin)
            && self.local_builds.get(plugin) == old.local_builds.get(plugin)
            && self.local_entries.get(plugin) == old.local_entries.get(plugin)
            && self.nested.get(plugin) == old.nested.get(plugin)
            && self.stores.get(plugin).map(|s| (&s.build, &s.functions))
                == old.stores.get(plugin).map(|s| (&s.build, &s.functions))
            && same_prefix(&self.actions, &old.actions, &prefix)
            && same_prefix(&self.hook_plans, &old.hook_plans, &prefix)
    }

    pub(super) fn scope(&self, plugin: &str) -> Result<&CancellationToken, String> {
        self.scopes
            .get(plugin)
            .filter(|scope| !scope.is_cancelled())
            .ok_or_else(|| "Runner plugin binding expired".into())
    }

    fn check(&self, build: &Artifact) -> Result<(), String> {
        self.scope(&build.id)?;
        if self.revoked.is_cancelled()
            || self.local_builds.get(&build.id) != Some(&build.code_hash)
            || self.local_entries.get(&build.id) != Some(&build.entry_hash)
        {
            return Err("Runner action build is no longer authorized".into());
        }
        Ok(())
    }

    pub(super) fn allow_action(&self, build: &Artifact, name: &str) -> Result<(), String> {
        self.check(build)?;
        if self.actions.get(&format!("{}/{name}", build.id)) != Some(&build.code_hash) {
            return Err("Runner action requires workspace authorization".into());
        }
        Ok(())
    }

    pub(super) fn artifact(&self, plugin: &str) -> Result<Artifact, String> {
        self.scope(plugin)?;
        Ok(Artifact {
            id: plugin.to_owned(),
            entry_hash: self
                .local_entries
                .get(plugin)
                .ok_or("Missing Runner entry")?
                .clone(),
            code_hash: self
                .local_builds
                .get(plugin)
                .ok_or("Missing Runner code")?
                .clone(),
        })
    }
}

fn same_prefix<T: PartialEq>(
    current: &BTreeMap<String, T>,
    old: &BTreeMap<String, T>,
    prefix: &str,
) -> bool {
    current
        .iter()
        .filter(|(k, _)| k.starts_with(prefix))
        .eq(old.iter().filter(|(k, _)| k.starts_with(prefix)))
}
