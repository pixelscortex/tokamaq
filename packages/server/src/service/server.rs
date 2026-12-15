use super::*;

impl Server {
    /// The embedded Runner gets exactly the same catalog as a connected personal
    /// machine. Admission to this method requires the trusted native host.
    pub fn runner_grants(
        &self,
        auth: crate::identity::AuthContext,
        proof: String,
    ) -> crate::machine_wire::Request {
        crate::actions::database_link::grants(self.runner.generation().as_deref(), auth, proof)
    }

    /// Attach the Runner that embeds this server before accepting workspace calls.
    pub fn attach_runner(
        &self,
        dispatch: impl Fn(crate::RunnerAction) -> crate::RunnerFuture + Send + Sync + 'static,
    ) -> Result<(), Error> {
        if self.runner.attach(Arc::new(dispatch)) {
            Ok(())
        } else {
            Err(Error::Invalid("Runner already attached".into()))
        }
    }

    pub(crate) fn machines(&self) -> &crate::actions::Machines {
        &self.runner
    }

    pub fn remote(&self) -> Option<Arc<crate::data::RemoteSync>> {
        self.remote.clone()
    }

    pub fn descriptor(&self) -> &Json {
        &self.descriptor
    }

    pub(crate) async fn inspect_tables(&self) -> Result<Json, Error> {
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::DatabaseInspect(Box::new(database_inspect::DatabaseInspect::Tables(
                self.descriptor.get("schema").cloned(),
                reply,
            ))),
        )?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub(crate) async fn inspect_table_rows(
        &self,
        query: database_inspect::TableRowsQuery,
    ) -> Result<Json, Error> {
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::DatabaseInspect(Box::new(database_inspect::DatabaseInspect::Rows(
                query,
                self.descriptor.get("schema").cloned(),
                reply,
            ))),
        )?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub(crate) async fn inspect_record(&self, id: String) -> Result<Json, Error> {
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::DatabaseInspect(Box::new(database_inspect::DatabaseInspect::Record(
                id, reply,
            ))),
        )?;
        wait.await.map_err(|_| Error::Closed)?
    }

    /// Ordered live metadata. descriptor() remains the legacy startup snapshot.
    pub async fn plugins(&self) -> Result<Json, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::Plugins(reply))?;
        wait.await.map_err(|_| Error::Closed)?
    }

    /// Core-only discovery for sign-in before a session exists. No request
    /// or session command exposes provider actions to windows.
    pub async fn sign_in_methods(&self) -> Result<Vec<crate::plugins::SignInMethod>, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::SignInMethods(reply))?;
        wait.await.map_err(|_| Error::Closed)?
    }

    /// Replaces the complete installation generation, including dependent callers.
    pub async fn reload_plugin(&self, id: String) -> Result<Json, Error> {
        self.reload_plugin_with_lease(id, None).await
    }

    pub(crate) async fn reload_plugin_with_lease(
        &self,
        id: String,
        lease: Option<tokio::sync::OwnedMutexGuard<()>>,
    ) -> Result<Json, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::Reload(id, lease, reply))?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub(crate) async fn current_plugins(&self) -> Result<Arc<crate::plugins::Loaded>, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::CurrentPlugins(reply))?;
        wait.await
            .map_err(|_| Error::Closed)?
            .ok_or_else(|| Error::Invalid("No plugin installation".into()))
    }

    pub(crate) async fn prepare_plugin_edit(
        &self,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, crate::plugins::release::Failure> {
        use crate::plugins::release::Failure;
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::PreparePluginEdit(guard, reply)).map_err(Failure::local)?;
        wait.await.map_err(|_| Failure::local(Error::Closed))?
    }

    pub(crate) async fn change_plugins(
        &self,
        change: crate::plugins::install::Change,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<(), crate::plugins::release::Failure> {
        use crate::plugins::release::Failure;
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::ChangePlugins {
                change,
                guard,
                reply,
            },
        )
        .map_err(Failure::local)?;
        wait.await.map_err(|_| Failure::local(Error::Closed))?
    }

    pub(crate) async fn load_local_plugin(
        &self,
        folder: std::path::PathBuf,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<Json, crate::plugins::release::Failure> {
        use crate::plugins::release::Failure;
        let guard = self.prepare_plugin_edit(guard).await?;
        let current = self.current_plugins().await.map_err(Failure::local)?;
        // Keep the edit lease through staging even if the request disconnects.
        let (build, guard) = tokio::task::spawn_blocking(move || {
            (
                crate::plugins::install::LocalBuild::prepare(&folder, &current.catalog),
                guard,
            )
        })
        .await
        .map_err(Failure::local)?;
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::LoadLocalPlugin(build, guard, reply),
        )
        .map_err(Failure::local)?;
        wait.await.map_err(|_| Failure::local(Error::Closed))?
    }

    pub(crate) async fn report_plugin_build_problem(
        &self,
        id: String,
        message: String,
    ) -> Result<(), Error> {
        let (reply, wait) = oneshot::channel();
        admit(
            &self.commands,
            Command::PluginBuildProblem(id, message, reply),
        )?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub async fn plugin_asset(
        &self,
        id: String,
        name: String,
    ) -> Result<Option<Arc<crate::plugins::Asset>>, Error> {
        self.plugin_asset_at(id, name, None).await
    }

    pub async fn plugin_asset_at(
        &self,
        id: String,
        name: String,
        revision: Option<String>,
    ) -> Result<Option<Arc<crate::plugins::Asset>>, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::Asset(revision, id, name, reply))?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub async fn plugin_runner_asset(
        &self,
        id: String,
        name: String,
    ) -> Result<Option<Vec<u8>>, Error> {
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::RunnerAsset(id, name, reply))?;
        wait.await.map_err(|_| Error::Closed)?
    }

    pub fn functions(&self) -> &[Json] {
        self.descriptor["functions"]
            .as_array()
            .expect("validated descriptor")
    }

    pub async fn connect(&self) -> Result<Session, Error> {
        self.connect_authenticated(
            crate::identity::AuthContext::local(),
            Default::default(),
            true,
        )
        .await
    }

    pub(crate) async fn update_user(
        &self,
        save: impl FnOnce() -> Result<crate::identity::User, String>,
    ) -> Result<crate::identity::User, String> {
        // Reserve notification capacity before persisting. An overloaded or
        // cancelled requester cannot leave connected clients on a stale role.
        let permit = self
            .commands
            .reserve()
            .await
            .map_err(|_| Error::Closed.to_string())?;
        let user = save()?;
        let (reply, wait) = oneshot::channel();
        permit.send(Command::UpdateUser(user.clone(), reply));
        wait.await.map_err(|_| Error::Closed.to_string())?;
        Ok(user)
    }

    pub async fn connect_as(&self, user: crate::identity::User) -> Result<Session, Error> {
        self.connect_authenticated(
            crate::identity::AuthContext::in_process(user),
            Default::default(),
            true,
        )
        .await
    }

    /// Local Runner transport. Only the authenticated device link supplies
    /// identity; do not decode an AuthContext from a window request.
    pub async fn connect_runner(
        &self,
        auth: crate::identity::AuthContext,
        revoked: tokio_util::sync::CancellationToken,
    ) -> Result<Session, Error> {
        self.connect_authenticated(auth, revoked, false).await
    }

    pub(crate) async fn connect_authenticated(
        &self,
        auth: crate::identity::AuthContext,
        revoked: tokio_util::sync::CancellationToken,
        local_continuations: bool,
    ) -> Result<Session, Error> {
        let auth = Arc::new(SessionIdentity {
            caller: std::sync::RwLock::new(auth),
            revoked,
            local_continuations,
        });
        let (reply, wait) = oneshot::channel();
        admit(&self.commands, Command::Connect(auth.clone(), reply))?;

        let (id, output, slow, alive) = wait.await.map_err(|_| Error::Closed)??;

        Ok(Session {
            sender: SessionSender {
                id,
                auth,
                commands: self.commands.clone(),
                slow,
                alive,
                wait_for_capacity: false,
            },
            output,
            cleanup: self.cleanup.clone(),
        })
    }

    pub(crate) async fn revoke_member(
        &self,
        identities: &crate::identity::Identities,
        id: String,
    ) -> Result<(), String> {
        // Reserve cleanup before revoking access so it still runs if the HTTP
        // caller disconnects after the revocation is saved.
        let permit = self
            .commands
            .reserve()
            .await
            .map_err(|_| Error::Closed.to_string())?;
        let removed = identities.remove_member(&id)?;
        let (reply, wait) = oneshot::channel();
        permit.send(Command::MemberRemoved {
            id,
            user: removed,
            reply,
        });
        wait.await.map_err(|_| Error::Closed.to_string())?
    }

    pub(crate) async fn clear_revoked_window_state(
        &self,
        identities: &crate::identity::Identities,
    ) -> Result<(), String> {
        let ids = identities.revoked_member_ids();
        if ids.is_empty() {
            return Ok(());
        }
        let (reply, wait) = oneshot::channel();
        self.commands
            .send(Command::RemoveUserWindowState(ids, reply))
            .await
            .map_err(|_| Error::Closed.to_string())?;
        wait.await.map_err(|_| Error::Closed.to_string())?
    }

    /// Ordered behind accepted commands; shields shutdown even if this await is
    /// cancelled. Busy (a native transaction still retained externally) keeps
    /// the service live so callers can finish that transaction and retry close.
    pub async fn close(&self) -> Result<(), Error> {
        if let Some(result) = self.closed.borrow().clone() {
            return result;
        }

        let (reply, wait) = oneshot::channel();
        // The first request enters a dedicated one-slot control lane even when
        // application admission is saturated. Once enqueued, cancellation cannot
        // retract it. Concurrent close callers wait for control-lane capacity or
        // the retained outcome; they cannot grow an unbounded shutdown queue.
        if self.closing.send(reply).await.is_err() {
            return self.await_closed().await;
        }

        match wait.await {
            Ok(result) => result,
            Err(_) => self.await_closed().await,
        }
    }

    async fn await_closed(&self) -> Result<(), Error> {
        // A cancelled close caller does not own the shutdown barrier. Retain its
        // completed outcome so retries cannot report Closed before locks release.
        let mut closed = self.closed.clone();

        loop {
            if let Some(result) = closed.borrow_and_update().clone() {
                return result;
            }
            closed.changed().await.map_err(|_| Error::Closed)?;
        }
    }
}
