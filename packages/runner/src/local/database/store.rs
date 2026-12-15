//! One physical store per (workspace, member, plugin). A replacement grant
//! waits for the previous writer's close barrier before reopening its files.

use super::{Grant, Link, Root};
use engine::{Bundle, Pool, PoolConfig};
use serde_json::Value;
use server::{
    Server,
    data::{DataSpace, Database, Storage},
    machine_wire::Request,
};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::{Mutex, Notify, OnceCell, watch};

pub(super) struct Store {
    pub(super) build: String,
    pub(super) functions: Vec<String>,
    path: PathBuf,
    lock: Arc<Mutex<()>>,
    server: OnceCell<Arc<Server>>,
    pub(super) dirty: Notify,
    pub(super) reconnected: Notify,
    pub(super) failures: watch::Sender<bool>,
    delivered: Notify,
}

fn path(base: &Path, workspace: &str, member: &str, plugin: &str) -> PathBuf {
    let identity = format!("{workspace}\0{member}\0{plugin}");
    base.join(format!("{:x}", Sha256::digest(identity)))
        .join("store")
}

impl Store {
    pub(super) fn new(
        root: &Root,
        workspace: &str,
        member: &str,
        plugin: &str,
        build: String,
        functions: Vec<String>,
    ) -> Result<Self, String> {
        DataSpace::plugin(plugin).map_err(|e| e.to_string())?;
        if member.is_empty()
            || member.contains('\0')
            || build.len() != 64
            || !build.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err("Invalid Runner database binding".into());
        }
        let path = path(&root.base, workspace, member, plugin);
        let mut locks = root.directories.lock().expect("database directories");
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = locks.get(&path).and_then(Weak::upgrade).unwrap_or_else(|| {
            let lock = Arc::new(Mutex::new(()));
            locks.insert(path.clone(), Arc::downgrade(&lock));
            lock
        });
        Ok(Self {
            build,
            functions,
            path,
            lock,
            server: OnceCell::new(),
            dirty: Notify::new(),
            reconnected: Notify::new(),
            failures: watch::Sender::new(false),
            delivered: Notify::new(),
        })
    }

    pub(super) async fn server(
        &self,
        grant: &Arc<Grant>,
        plugin: &str,
    ) -> Result<Arc<Server>, String> {
        let scope = grant.scope(plugin)?;
        if let Some(server) = self.server.get() {
            return Ok(server.clone());
        }
        // Opening the datastore from a nested plugin action can exhaust a
        // worker stack. A tracked task also keeps the lease through startup
        // and shutdown even when the original caller goes away.
        let owner = grant.clone();
        let plugin = plugin.to_owned();
        let start = grant.root.tasks.spawn(async move {
            let slot = &owner.stores[&plugin];
            slot.server
                .get_or_try_init(|| slot.initialize(&owner, &plugin))
                .await
                .cloned()
        });
        tokio::select! {
            biased;
            () = scope.cancelled() => Err("Runner database access was revoked".into()),
            server = start => server.map_err(|e|e.to_string())?,
        }
    }

    async fn initialize(&self, grant: &Arc<Grant>, plugin: &str) -> Result<Arc<Server>, String> {
        let lease = self.lock.clone().lock_owned().await;
        let scope = grant.scope(plugin)?;
        let source = self.source(grant, plugin).await?;
        let bundle = Bundle::new(source, None).map_err(|e| e.to_string())?;
        let space = DataSpace::plugin(plugin).map_err(|e| e.to_string())?;
        let pool = Pool::new(PoolConfig {
            workers: 1,
            ..Default::default()
        })
        .map_err(|e| e.to_string())?;
        crate::ownership::private_directory(self.path.parent().expect("store parent"))
            .map_err(|e| e.to_string())?;
        let database = Box::pin(self.open(&grant.auth.device.id)).await?;
        let bundle = Bundle::new("", None)
            .expect("no source map")
            .with_transactions(bundle);
        // Erase the deeply nested datastore initialization future at the
        // host boundary; every local call shares this lazy initialization.
        let startup: std::pin::Pin<Box<dyn Future<Output = _> + Send>> = Box::pin(
            Server::load_runner_in_space(database, Arc::new(pool), Arc::new(bundle), space),
        );
        let backend = startup.await.map_err(|e| e.to_string())?;
        let backend = Arc::new(backend);
        // A retained publisher must not keep obsolete generations, other
        // plugins' stores or private hook plans alive.
        let slot = grant.stores[plugin].clone();
        let link = grant.link.clone();
        let auth = grant.auth.clone();
        let scope = scope.clone();
        let plugin = plugin.to_owned();
        let server = backend.clone();
        grant.root.tasks.spawn(async move {
            tokio::select! {
                biased;
                () = scope.cancelled() => {},
                () = slot.deliver(&link,&auth, &server, &plugin) => {},
            }
            if let Err(error) = server.close().await {
                eprintln!("Runner database shutdown failed: {error}");
            }
            drop(lease);
        });
        Ok(backend)
    }

    async fn open(&self, device: &str) -> Result<Database, String> {
        let mut database = Database::open(Storage::Disk(self.path.clone()))
            .await
            .map_err(|e| e.to_string())?;
        let bound = async {
            let mut tx = database.begin().await?;
            if let Err(error) = Box::pin(tx.bind_publication_owner(device, &self.build)).await {
                tx.rollback().await?;
                return Err(error);
            }
            let rejected = tx.publication_status().await?.rejected > 0;
            tx.commit().await?;
            Ok(rejected)
        }
        .await;
        match bound {
            Ok(rejected) => {
                self.failures.send_replace(rejected);
                Ok(database)
            }
            Err(error) => {
                database
                    .close()
                    .await
                    .map_err(|close| format!("{error}; close failed: {close}"))?;
                Err(error.to_string())
            }
        }
    }

    async fn source(&self, grant: &Grant, plugin: &str) -> Result<String, String> {
        const FILE: &str = "runner-db.js";
        let bytes = match grant.link.as_ref() {
            Link::Local(server) => server
                .plugin_runner_asset(plugin.into(), FILE.into())
                .await
                .map_err(|e| e.to_string())?
                .ok_or("Runner database bundle unavailable")?,
            Link::Remote(link) => {
                let cache = self.path.with_file_name(format!("{}.js", self.build));
                // A verified, locally installed build does not need a download.
                let root = grant.root.plugins.as_ref();
                let folder = root.join(plugin);
                for path in [
                    cache.clone(),
                    folder.join(FILE),
                    folder.join("dist").join(FILE),
                    root.join(FILE),
                    root.join("dist").join(FILE),
                ] {
                    if let Ok(bytes) = tokio::fs::read(path).await
                        && self.matches(&bytes)
                    {
                        return String::from_utf8(bytes)
                            .map_err(|_| "Invalid Runner database source".into());
                    }
                }
                let source = link
                    .lock()
                    .expect("remote link")
                    .source
                    .clone()
                    .ok_or("Missing Runner artifact source")?;
                let client = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(30))
                    .build()
                    .map_err(|e| e.to_string())?;
                let bytes =
                    crate::artifact::fetch_runner_file(&client, &source, plugin, FILE).await?;
                if !self.matches(&bytes) {
                    return Err("Runner database bundle hash mismatch".into());
                }
                let dir = cache.parent().expect("cache parent");
                crate::ownership::private_directory(dir).map_err(|e| e.to_string())?;
                // Cache corruption never changes which bytes are executed.
                let _ = tokio::fs::write(cache, &bytes).await;
                bytes
            }
        };
        if !self.matches(&bytes) {
            return Err("Runner database bundle hash mismatch".into());
        }
        String::from_utf8(bytes).map_err(|_| "Invalid Runner database source".into())
    }

    fn matches(&self, bytes: &[u8]) -> bool {
        format!("{:x}", Sha256::digest(bytes)) == self.build
    }

    async fn publish(
        &self,
        link: &Link,
        auth: &super::AuthContext,
        plugin: &str,
        batch: Value,
    ) -> Result<Value, String> {
        match link {
            Link::Local(server) => server.publish(auth, plugin, &self.build, batch).await,
            Link::Remote(link) => {
                let peer = link.lock().expect("remote link").peer.clone();
                if peer.stop().is_cancelled() {
                    return Err("Workspace disconnected".into());
                }
                peer.call(
                    peer.next_id(),
                    Request::Publish {
                        plugin: plugin.to_owned(),
                        build: self.build.clone(),
                        batch,
                    },
                )
                .await
                .map_err(|_| "Workspace publication interrupted".into())
            }
        }
    }

    async fn deliver(&self, link: &Link, auth: &super::AuthContext, server: &Server, plugin: &str) {
        let mut delay = Duration::from_millis(100);
        loop {
            let result = async {
                let Some(batch) = server.pending_publication().await? else {
                    self.dirty.notified().await;
                    return Ok::<(), String>(());
                };
                let response = tokio::time::timeout(
                    Duration::from_secs(10),
                    self.publish(link, auth, plugin, batch.clone()),
                )
                .await
                .map_err(|_| "Publication timed out")??;
                // A missing replay prefix can also fence the writer. A
                // successful replay will simply find no rejected previews.
                let check_failures = response["expected"].is_number()
                    || response["accepted"]
                        .as_array()
                        .is_some_and(|acks| acks.iter().any(|ack| ack == false));
                server.confirm_publication(batch, response).await?;
                if check_failures {
                    self.failures.send_replace(true);
                }
                self.delivered.notify_waiters();
                Ok(())
            }
            .await;
            if result.is_err() {
                tokio::select! {
                    () = tokio::time::sleep(delay) => {},
                    () = self.reconnected.notified() => {},
                }
                delay = (delay * 2).min(Duration::from_secs(5));
            } else {
                delay = Duration::from_millis(100);
            }
        }
    }

    /// Wait for the accepted prefix seen at entry, never for a different
    /// active producer to stop appending. A timeout does not erase the outbox.
    pub(super) async fn flush(&self, server: &Server, scope: &str) -> Result<(), String> {
        let status = server.publication_status().await?;
        let through = status.head + status.pending as u64;
        self.dirty.notify_one();
        tokio::time::timeout(Duration::from_secs(45), async {
            loop {
                let next = self.delivered.notified();
                let status = server.publication_status_for(scope).await?;
                if status.rejected > 0 {
                    return Err("The workspace rejected a Runner publication".into());
                }
                if status.head >= through {
                    return Ok(());
                }
                next.await;
            }
        })
        .await
        .map_err(|_| "Runner publications have not been acknowledged")?
    }
}

impl Grant {
    pub(super) fn resume(self: &Arc<Self>) {
        for (plugin, store) in &self.stores {
            if store.server.get().is_some() || !store.path.exists() {
                continue;
            }
            let plugin = plugin.clone();
            let grant = self.clone();
            self.root.tasks.spawn(async move {
                let slot = &grant.stores[&plugin];
                if slot.server(&grant, &plugin).await.is_err() && !grant.revoked.is_cancelled() {
                    eprintln!("Runner database for {plugin} could not reopen");
                }
            });
        }
    }
}
