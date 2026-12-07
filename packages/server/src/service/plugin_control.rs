use super::*;
use crate::plugins::{
    Artifact, Loaded, MemberEvent, install,
    release::{self, Failure},
};
use std::path::Path;

#[derive(Default)]
pub(super) struct Problems {
    by_id: BTreeMap<String, Json>,
    snapshot: u64,
    catalog: Option<String>,
}

impl Problems {
    fn update_catalog(&mut self, loaded: &Loaded) {
        self.snapshot = self.snapshot.wrapping_add(1);
        self.catalog = if self.by_id.is_empty() {
            None
        } else {
            Some(self.metadata(loaded).to_string())
        };
    }

    fn metadata(&self, loaded: &Loaded) -> Json {
        let mut metadata = loaded.metadata();
        metadata["problems"] = serde_json::json!(self.by_id);
        metadata
    }
}

impl Coordinator {
    pub(super) fn metadata(&self) -> Result<Json, Error> {
        let plugins = self.plugins.as_ref().ok_or_else(|| {
            Error::Invalid("Server uses a legacy bundle, not a plugin installation".into())
        })?;

        Ok(self.plugin_problems.metadata(plugins))
    }

    pub(super) fn catalog_page(&self, revision: Option<&str>, offset: u64) -> Result<Json, String> {
        let loaded = self.plugins.as_ref().ok_or("No plugin installation")?;

        let generation = &loaded.catalog.revision;
        let snapshot = format!("{generation}:{}", self.plugin_problems.snapshot);
        if revision.is_some_and(|r| r != snapshot && r != generation) {
            return Err("Plugin generation changed".into());
        }
        // Pin the catalog (including transient problems) separately from the
        // artifact revision, so problem updates do not retire working assets.
        let text = self
            .plugin_problems
            .catalog
            .as_ref()
            .unwrap_or(&loaded.catalog_text);

        let start = usize::try_from(offset).map_err(|_| "Invalid catalog offset")?;

        if start > text.len() || !text.is_char_boundary(start) {
            return Err("Invalid catalog offset".into());
        }
        // Byte pages also bound a single unusually large manifest. Escaping can
        // expand 8 KiB at most sixfold, safely below either transport's cap.
        let mut end = (start + 8192).min(text.len());

        while !text.is_char_boundary(end) {
            end -= 1;
        }

        Ok(
            serde_json::json!({"revision":generation, "snapshot":snapshot, "text":&text[start..end], "next":end,"done":end == text.len()}),
        )
    }

    pub(super) async fn control(&mut self, command: Command) {
        match command {
            Command::Storage(command) => Box::pin(self.storage_command(*command)).await,
            Command::UpdateUser(user, reply) => {
                for client in self.sessions.values_mut() {
                    let mut current = client.auth.caller.write().expect("auth lock");
                    if current.user.id != user.id || current.user == user {
                        continue;
                    }
                    current.user = user.clone();
                    for subscription in client.subscriptions.values_mut() {
                        subscription.dirty = true;
                    }
                }
                self.refresh().await;
                let _ = reply.send(());
            }
            Command::MemberAdded(user, reply) => {
                Box::pin(self.member_hooks(MemberEvent::Added, &user)).await;
                let _ = reply.send(());
            }
            Command::MemberRemoved { id, user, reply } => {
                let result = Box::pin(window_state::remove_users(&self.database, &[id])).await;
                if let Some(user) = user {
                    Box::pin(self.member_hooks(MemberEvent::Removed, &user)).await;
                }
                let _ = reply.send(result);
            }
            Command::MemberAccountAbandoned {
                user,
                cleanup,
                reply,
            } => {
                Box::pin(self.abandon_member_account(&user, cleanup)).await;
                let _ = reply.send(());
            }
            Command::RemoveUserWindowState(ids, reply) => {
                let result = Box::pin(window_state::remove_users(&self.database, &ids)).await;
                let _ = reply.send(result);
            }
            Command::RunFunction(call) => self.run_function(call).await,
            Command::RunSignIn(request) => self.start_sign_in(request),
            Command::SignInMethods(reply) => {
                let result = match &self.plugins {
                    Some(loaded) => loaded.sign_in_methods(),
                    None => Ok(Vec::new()),
                };
                let _ = reply.send(result);
            }
            Command::HttpAction(id, path, reply) => self.reply_http_route(&id, &path, reply),
            command => Box::pin(self.control_plugins(command)).await,
        }
    }

    async fn control_plugins(&mut self, command: Command) {
        match command {
            Command::CurrentPlugins(reply) => drop(reply.send(self.plugins.clone())),
            Command::Plugins(reply) => drop(reply.send(self.metadata())),
            Command::Asset(revision, id, name, reply) => {
                drop(reply.send(self.plugin_asset(revision.as_deref(), &id, &name)));
            }
            Command::PreparePluginEdit(guard, reply) => {
                let _ = reply.send(self.recover_plugin_folders().map(|()| guard));
            }
            Command::ChangePlugins {
                change,
                guard,
                reply,
            } => {
                let result = Box::pin(self.change_plugins(change)).await;
                drop(guard);
                let _ = reply.send(result);
            }
            Command::LoadLocalPlugin(folder, guard, reply) => {
                let result = Box::pin(self.load_local_plugin(&folder)).await;
                drop(guard);
                let _ = reply.send(result);
            }
            Command::PluginBuildProblem(id, message, reply) => {
                let result = self.set_plugin_problem(id, "build", &message);
                let _ = reply.send(result);
            }
            Command::Reload(id, reply) => {
                let result = self.reload(&id).await;

                let _ = reply.send(result);
            }
            _ => unreachable!("application commands have their own admission path"),
        }
    }

    fn plugin_asset(
        &self,
        revision: Option<&str>,
        id: &str,
        name: &str,
    ) -> Result<Option<Arc<crate::plugins::Asset>>, Error> {
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Error::Invalid("No plugin installation".into()))?;
        if revision.is_some_and(|value| value != loaded.catalog.revision) {
            return Ok(None);
        }
        Ok(loaded
            .catalog
            .plugins
            .get(id)
            .and_then(|plugin| plugin.ui_asset(name)))
    }

    async fn member_hooks(&mut self, event: MemberEvent, user: &crate::identity::User) {
        let Some(loaded) = self.plugins.clone() else {
            return;
        };
        let targets = loaded.member_hooks(event, None);
        self.run_member_hooks(event, user, loaded, targets).await;
    }

    async fn abandon_member_account(
        &mut self,
        user: &crate::identity::User,
        cleanup: sign_in::MemberAccountCleanup,
    ) {
        self.run_member_hooks(
            MemberEvent::Removed,
            user,
            cleanup.generation,
            cleanup.targets,
        )
        .await;
    }

    async fn run_member_hooks(
        &mut self,
        event: MemberEvent,
        user: &crate::identity::User,
        generation: Arc<crate::plugins::Loaded>,
        targets: Vec<String>,
    ) {
        let args = serde_json::json!(user);
        for target in targets {
            // Hooks run as private mutations so they can update plugin data
            // without borrowing the managing person's session or device.
            let result = Box::pin(self.invoke_function_in(
                Some(generation.clone()),
                &target,
                args.clone(),
                true,
                Default::default(),
            ))
            .await;
            if !matches!(result, Ok(value) if crate::protocol::failure_kind(&value).is_none()) {
                eprintln!(
                    "Membership hook failed: {} {target} member={:?}",
                    event.name(),
                    user.id
                );
            }
        }
        self.drain_changes();
        self.refresh().await;
    }

    pub(super) async fn reload(&mut self, id: &str) -> Result<Json, Error> {
        if id == "auth" {
            return Err(Error::Invalid("auth is built into the server".into()));
        }
        self.reload_plugins(Some(id), None, None).await
    }

    fn recover_plugin_folders(&self) -> Result<(), Failure> {
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Failure::input("No plugin installation"))?;
        install::recover(&loaded.catalog.plugins_folder, self.database.directory())
            .map_err(Failure::local)
    }

    async fn change_plugins(&mut self, change: install::Change) -> Result<(), Failure> {
        let previous = self
            .plugins
            .clone()
            .ok_or_else(|| Failure::input("No plugin installation"))?;
        let root = &previous.catalog.plugins_folder;
        let plan = change
            .plan(root, &previous.catalog)
            .map_err(|error| Failure::release(error.to_string()))?;
        let mut folders =
            install::Folders::new(root, self.database.directory()).map_err(Failure::local)?;
        if let Err(error) = plan.apply(&mut folders) {
            folders.restore().map_err(Failure::local)?;
            return Err(Failure::local(error));
        }

        if let Err(error) = self
            .reload_plugins(None, Some(&change), Some(&mut folders))
            .await
        {
            if let Err(restore) = folders.restore() {
                return Err(Failure::local(format!("{error}; {restore}")));
            }
            // A late failure may have persisted candidate metadata. Reload
            // from the previous folders and the live generation's sources.
            if let Err(restore) = self.reload_plugins(None, None, None).await {
                eprintln!("Could not reload restored plugin folders: {restore}");
            }
            return Err(Failure::release(error.to_string()));
        }
        folders.finish();
        Ok(())
    }

    fn set_plugin_problem(&mut self, id: String, phase: &str, message: &str) -> Result<(), Error> {
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Error::Invalid("No plugin installation".into()))?;
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.plugin_problems.by_id.insert(
            id,
            serde_json::json!({ "phase":phase, "message":message, "at":at }),
        );
        self.plugin_problems.update_catalog(loaded);
        self.notify_plugins_changed(Vec::new());
        Ok(())
    }

    async fn load_local_plugin(&mut self, folder: &Path) -> Result<Json, Failure> {
        let manifest = match install::local_manifest(folder) {
            Ok(manifest) => manifest,
            Err((Some(id), error)) if release::valid_id(&id) && !release::built_in(&id) => {
                let reason = error.to_string();
                let _ = self.set_plugin_problem(id, "load", &reason);
                return Err(Failure::release(reason));
            }
            Err((_, error)) => return Err(Failure::input(error.to_string())),
        };
        let id = manifest.plugin.id.clone();
        if !release::valid_id(&id) || release::built_in(&id) {
            return Err(Failure::input(format!(
                "Invalid or built-in plugin ID: {id}"
            )));
        }
        let result = self.swap_local_plugin(folder, manifest).await;
        if let Err(failure) = &result {
            let _ = self.set_plugin_problem(id, "load", &failure.reason);
        }
        result
    }

    async fn swap_local_plugin(
        &mut self,
        folder: &Path,
        manifest: crate::plugins::Manifest,
    ) -> Result<Json, Failure> {
        let id = manifest.plugin.id.clone();
        let previous = self
            .plugins
            .clone()
            .ok_or_else(|| Failure::input("No plugin installation"))?;
        self.recover_plugin_folders()?;
        let replacing = install::check_local_target(&previous.catalog, &id)
            .map_err(|error| Failure::release(error.to_string()))?;
        let artifact = Arc::new(
            Artifact::read_reusing(folder, manifest, None)
                .map_err(|error| Failure::release(error.to_string()))?,
        );
        let catalog = previous
            .catalog
            .with_local_build(artifact, &previous.skipped)
            .map_err(|error| Failure::release(error.to_string()))?;
        let candidate = Loaded::load_reusing(catalog, &self.pool, Some(&previous), Some(&id))
            .await
            .map_err(|error| Failure::release(error.to_string()))?;
        for required in std::iter::once(&id).chain(previous.catalog.plugins.keys()) {
            if !candidate.catalog.plugins.contains_key(required) {
                let reason = candidate
                    .skipped
                    .get(required)
                    .map(String::as_str)
                    .or_else(|| candidate.catalog.scan_skip_reason(required))
                    .unwrap_or("the plugin is missing from the candidate catalog");
                return Err(Failure::release(format!("{required}: {reason}")));
            }
        }
        let grants = Box::pin(candidate.stage_local_grants(&self.database, &previous))
            .await
            .map_err(|error| Failure::release(error.to_string()))?;
        let placed = self.place_local_candidate(&id, replacing, &previous, &candidate);
        let committed = match placed {
            Ok(mut folders) => {
                async {
                    Box::pin(grants.commit()).await.map_err(Failure::local)?;
                    folders.commit_local().map_err(Failure::local)?;
                    Ok(folders)
                }
                .await
            }
            Err(error) => match Box::pin(grants.rollback()).await {
                Ok(()) => Err(error),
                Err(rollback) => Err(Failure::local(format!("{}; {rollback}", error.reason))),
            },
        };
        let folders = match committed {
            Ok(folders) => folders,
            Err(error) => {
                self.recover_plugin_folders().map_err(|restore| {
                    Failure::local(format!("{}; {}", error.reason, restore.reason))
                })?;
                return Err(error);
            }
        };
        let revision = candidate.catalog.revision.clone();
        self.publish_reload(Arc::new(candidate), None, Some(&id))
            .await
            .map_err(Failure::local)?;
        folders.finish();
        Ok(serde_json::json!({ "id":id, "revision":revision }))
    }

    fn place_local_candidate(
        &self,
        id: &str,
        replacing: bool,
        previous: &Loaded,
        candidate: &Loaded,
    ) -> Result<install::Folders, Failure> {
        let directory = self.database.directory();
        let root = &previous.catalog.plugins_folder;
        let stage = install::stage(root).map_err(Failure::local)?;
        candidate.catalog.plugins[id]
            .write_local_build(stage.path())
            .map_err(Failure::local)?;
        let mut folders = install::Folders::new(root, directory).map_err(Failure::local)?;
        folders
            .place_local(
                id,
                replacing,
                previous.catalog.sources.get(id).cloned(),
                stage.path(),
            )
            .map_err(Failure::local)?;
        install::persist_sources(directory, &candidate.catalog.sources).map_err(Failure::local)?;
        candidate
            .catalog
            .persist_install_order(directory)
            .map_err(Failure::local)?;
        Ok(folders)
    }

    async fn reload_plugins(
        &mut self,
        id: Option<&str>,
        change: Option<&install::Change>,
        folders: Option<&mut install::Folders>,
    ) -> Result<Json, Error> {
        let root = self
            .plugin_root
            .as_ref()
            .ok_or_else(|| Error::Invalid("No plugin installation to reload".into()))?;

        let catalog = match &self.plugins {
            Some(previous) => {
                let sources = &previous.catalog.sources;
                let sources =
                    change.map_or_else(|| sources.clone(), |change| change.sources(sources));
                crate::plugins::Catalog::read_for_reload(root, &previous.catalog, id, sources)?
            }
            None => crate::plugins::Catalog::read(root)?,
        };
        if let Some(id) = id
            && !catalog.plugins.contains_key(id)
            && !catalog.removed_plugins.iter().any(|removed| removed == id)
        {
            let reason = catalog
                .scan_skip_reason(id)
                .map_or_else(|| format!("Plugin is not installed: {id}"), str::to_owned);
            return Err(Error::Invalid(reason));
        }

        let candidate =
            crate::plugins::Loaded::load_reusing(catalog, &self.pool, self.plugins.as_deref(), id)
                .await?;
        if let Some(change) = change {
            change.check(&candidate.catalog, &candidate.skipped)?;
        }
        if id.is_none()
            && let Some(previous) = &self.plugins
        {
            for id in previous.catalog.plugins.keys() {
                if !change.is_some_and(|change| change.skips(id))
                    && !candidate.catalog.plugins.contains_key(id)
                {
                    let reason = candidate
                        .skipped
                        .get(id)
                        .map(String::as_str)
                        .or_else(|| candidate.catalog.scan_skip_reason(id))
                        .unwrap_or("the plugin is missing from the candidate catalog");
                    return Err(Error::Invalid(format!("{id}: {reason}")));
                }
            }
        }
        self.commit_reload(candidate, folders).await
    }

    async fn commit_reload(
        &mut self,
        mut candidate: crate::plugins::Loaded,
        folders: Option<&mut install::Folders>,
    ) -> Result<Json, Error> {
        Box::pin(candidate.record_grants(&self.database, self.plugins.as_deref())).await?;
        install::persist_sources(self.database.directory(), &candidate.catalog.sources)?;
        candidate
            .catalog
            .persist_install_order(self.database.directory())?;
        self.publish_reload(Arc::new(candidate), folders, None)
            .await
    }

    async fn publish_reload(
        &mut self,
        candidate: Arc<Loaded>,
        folders: Option<&mut install::Folders>,
        clear_problem: Option<&str>,
    ) -> Result<Json, Error> {
        self.runner
            .update_plugins(Some(candidate.clone()))
            .map_err(|error| Error::Invalid(error.to_string()))?;
        // This command follows every previously accepted invocation's complete
        // commit/rollback. Nothing below can fail before the generation swap.
        self.retire_actions_for_reload(&candidate);
        self.kinds = candidate.client_kinds();

        let changed = self.changed_plugins(&candidate);
        self.plugins = Some(candidate.clone());
        if let Some(folders) = folders {
            folders.commit();
        }

        // Cleanup cannot roll back a committed generation. Report failures in
        // the server log and still attempt each independent cleanup.
        let removed = &candidate.catalog.removed_plugins;
        if let Err(error) = Box::pin(window_state::remove_plugins(&self.database, removed)).await {
            eprintln!("Could not remove plugin window state: {error}");
        }
        match Box::pin(self.storage_records.remove_plugins(&self.database, removed)).await {
            Ok(removed) => self.unlink_storage(Ok(removed), None),
            Err(error) => eprintln!("Could not remove plugin storage records: {error}"),
        }

        if let Some(id) = clear_problem {
            self.plugin_problems.by_id.remove(id);
        }
        self.plugin_problems.update_catalog(&candidate);
        self.notify_plugins_changed(changed.into_iter().collect());
        self.invalidate(None);
        self.refresh().await;
        self.metadata()
    }

    fn notify_plugins_changed(&mut self, plugins: Vec<String>) {
        let Some(loaded) = &self.plugins else {
            return;
        };
        // Use the same bounded ordered stream as data updates. Problem-only
        // events carry no changed modules and leave the artifact revision alone.
        let event = Event::PluginChanged {
            plugins,
            catalog: serde_json::json!({"revision": loaded.catalog.revision, "paged": true}),
        };
        for session in self.sessions.keys().copied().collect::<Vec<_>>() {
            self.emit(session, event.clone());
        }
    }

    fn changed_plugins(
        &self,
        candidate: &crate::plugins::Loaded,
    ) -> std::collections::BTreeSet<String> {
        let Some(previous) = &self.plugins else {
            return Default::default();
        };
        previous
            .catalog
            .plugins
            .keys()
            .chain(candidate.catalog.plugins.keys())
            .filter(|id| !candidate.same_plugin(previous, id))
            .cloned()
            .collect()
    }

    fn retire_actions_for_reload(&self, candidate: &crate::plugins::Loaded) {
        let Some(previous) = &self.plugins else {
            return;
        };
        if let Some(process) = &self.action_process {
            for (id, source) in &previous.action_sources {
                if !candidate.same_action_source(previous, id) {
                    process.retire(source);
                }
            }
        }
    }

    pub(super) fn asset_page(
        &mut self,
        session: u64,
        id: u64,
        plugin: String,
        name: String,
        revision: String,
        offset: u64,
    ) {
        let result = (|| {
            let loaded = self.plugins.as_ref().ok_or("No plugin installation")?;

            if loaded.catalog.revision != revision {
                return Err("Plugin generation changed".to_owned());
            }

            let bytes = loaded
                .catalog
                .plugins
                .get(&plugin)
                .and_then(|p| p.ui_asset(&name))
                .ok_or("Unknown plugin UI asset")?;
            bytes.page(offset).map_err(|e| e.to_string())
        })();
        self.respond(session, id, result);
    }
}
