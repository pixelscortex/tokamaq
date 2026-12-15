use super::*;
use crate::plugins::{
    GrantUndo, Loaded, MemberEvent, install,
    release::{self, Failure},
};
use std::{collections::VecDeque, path::Path};

const MAX_PLUGIN_PROBLEMS: usize = 64;
const MAX_PROBLEM_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct Problems {
    by_id: BTreeMap<String, Json>,
    oldest_first: VecDeque<String>,
    snapshot: u64,
    catalog: Option<String>,
}

impl Problems {
    fn remove(&mut self, id: &str) {
        self.by_id.remove(id);
        self.oldest_first.retain(|entry| entry != id);
    }

    fn set(&mut self, id: String, phase: &str, message: &str, at: u64) {
        self.remove(&id);
        if self.oldest_first.len() == MAX_PLUGIN_PROBLEMS
            && let Some(oldest) = self.oldest_first.pop_front()
        {
            self.by_id.remove(&oldest);
        }
        let end = message.floor_char_boundary(MAX_PROBLEM_BYTES);
        let mut problem = serde_json::json!({ "phase":phase, "message":&message[..end], "at":at });
        if end < message.len() {
            problem["truncated"] = true.into();
        }
        self.oldest_first.push_back(id.clone());
        self.by_id.insert(id, problem);
    }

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

fn check_local_candidate(id: &str, previous: &Loaded, candidate: &Loaded) -> Result<(), Failure> {
    for required in std::iter::once(id).chain(previous.catalog.plugins.keys().map(String::as_str)) {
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
    Ok(())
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
            Command::RunnerEvent(delivery) => self.deliver_runner(*delivery),
            Command::RunnerScope(request) => self.admit_runner_scope(*request),
            Command::Publication(request) => Box::pin(self.publication(*request)).await,
            Command::Storage(command) => Box::pin(self.storage_command(*command)).await,
            Command::DatabaseInspect(request) => Box::pin(self.inspect_database(*request)).await,
            Command::UpdateUser(user, reply) => {
                for client in self.sessions.values_mut() {
                    let mut current = client.auth.caller.write().expect("auth lock");
                    if current.user.id != user.id || current.user == user {
                        continue;
                    }
                    current.user = user.clone();
                    for subscription in client.subscriptions.values_mut() {
                        subscription.live.invalidate(None);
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
            Command::RunnerAsset(id, name, reply) => {
                drop(reply.send(self.plugin_runner_asset(&id, &name)));
            }
            Command::PreparePluginEdit(guard, reply) => {
                let _ = reply.send(
                    Box::pin(self.recover_plugin_folders())
                        .await
                        .map(|()| guard),
                );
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
            Command::LoadLocalPlugin(build, guard, reply) => {
                let result = Box::pin(self.load_local_plugin(build)).await;
                drop(guard);
                let _ = reply.send(result);
            }
            Command::PluginBuildProblem(id, message, reply) => {
                let result = self.set_plugin_problem(id, "build", &message);
                let _ = reply.send(result);
            }
            Command::Reload(id, lease, reply) => {
                let result = self.reload(&id).await;
                drop(lease);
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

    fn plugin_runner_asset(&self, id: &str, name: &str) -> Result<Option<Vec<u8>>, Error> {
        const MAX_RUNNER_ASSET_BYTES: u64 = 16 * 1024 * 1024;
        if !matches!(
            name,
            "manifest.json" | "local-entry.js" | "local.js" | "runner-db.js"
        ) {
            return Ok(None);
        }
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Error::Invalid("No plugin installation".into()))?;
        let Some(plugin) = loaded.catalog.plugins.get(id) else {
            return Ok(None);
        };
        if name == "runner-db.js" {
            return plugin
                .runner_db_asset()
                .filter(|asset| asset.len <= MAX_RUNNER_ASSET_BYTES)
                .map(|asset| asset.read(0, MAX_RUNNER_ASSET_BYTES as usize))
                .transpose();
        }
        if plugin.manifest.entries.local.is_none()
            && !(name == "manifest.json" && plugin.manifest.entries.runner_db.is_some())
        {
            return Ok(None);
        }
        let Some(folder) = loaded.catalog.folders.get(id) else {
            return Ok(None);
        };
        let Ok(canonical_root) = folder.canonicalize() else {
            return Ok(None);
        };
        let Ok(canonical_file) = folder.join(name).canonicalize() else {
            return Ok(None);
        };
        if !canonical_file.starts_with(&canonical_root) {
            return Ok(None);
        }
        let meta = std::fs::metadata(&canonical_file).map_err(|e| Error::Invalid(e.to_string()))?;
        if !meta.is_file() || meta.len() > MAX_RUNNER_ASSET_BYTES {
            return Ok(None);
        }
        let bytes = std::fs::read(&canonical_file).map_err(|e| Error::Invalid(e.to_string()))?;
        Ok(Some(bytes))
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

    async fn recover_plugin_folders(&self) -> Result<(), Failure> {
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Failure::input("No plugin installation"))?;
        Box::pin(install::recover(
            &loaded.catalog.plugins_folder,
            &self.database,
        ))
        .await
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
        if let Some(remote) = self.database.remote()
            && let Some(broker) = self.storage_folder.broker()
        {
            let sources = self
                .plugins
                .as_ref()
                .map(|loaded| loaded.catalog.sources.clone())
                .unwrap_or_default();
            crate::plugins::cloud_sync::persist(root, &sources, &remote, broker)
                .await
                .map_err(|error| Failure::local(format!("Persist cloud plugins: {error}")))?;
        }
        Ok(())
    }

    fn set_plugin_problem(&mut self, id: String, phase: &str, message: &str) -> Result<(), Error> {
        if !release::valid_id(&id) || release::built_in(&id) {
            return Err(Error::Invalid(format!(
                "Invalid or built-in plugin ID: {id}"
            )));
        }
        let loaded = self
            .plugins
            .as_ref()
            .ok_or_else(|| Error::Invalid("No plugin installation".into()))?;
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.plugin_problems.set(id, phase, message, at);
        self.plugin_problems.update_catalog(loaded);
        self.notify_plugins_changed(Vec::new());
        Ok(())
    }

    async fn load_local_plugin(
        &mut self,
        build: install::LocalPreparation,
    ) -> Result<Json, Failure> {
        let build = match build {
            Ok(build) => build,
            Err((id, failure)) => {
                if let Some(id) = id {
                    let _ = self.set_plugin_problem(id, "load", &failure.reason);
                }
                return Err(failure);
            }
        };
        let id = build.artifact.manifest.plugin.id.clone();
        let result = self.swap_local_plugin(&id, build).await;
        if let Err(failure) = &result {
            let _ = self.set_plugin_problem(id, "load", &failure.reason);
        }
        result
    }

    async fn swap_local_plugin(
        &mut self,
        id: &str,
        build: install::LocalBuild,
    ) -> Result<Json, Failure> {
        let previous = self
            .plugins
            .clone()
            .ok_or_else(|| Failure::input("No plugin installation"))?;
        let catalog = previous
            .catalog
            .with_local_build(build.artifact, &previous.skipped)
            .map_err(|error| Failure::release(error.to_string()))?;
        let candidate = Loaded::load_reusing(catalog, &self.pool, Some(&previous), None)
            .await
            .map_err(|error| Failure::release(error.to_string()))?;
        check_local_candidate(id, &previous, &candidate)?;
        let (grants, undo) = Box::pin(candidate.stage_local_grants(&self.database, &previous))
            .await
            .map_err(|error| Failure::release(error.to_string()))?;
        let placed = self.place_local_candidate(
            id,
            build.replacing,
            &previous,
            &candidate,
            build.staged.path(),
            undo,
        );
        let committed = match placed {
            Ok(folders) => Box::pin(grants.commit())
                .await
                .map(|()| folders)
                .map_err(Failure::local),
            Err(error) => {
                let error = match Box::pin(grants.rollback()).await {
                    Ok(()) => error,
                    Err(rollback) => Failure::local(format!("{}; {rollback}", error.reason)),
                };
                Err(error)
            }
        };
        let mut folders = match committed {
            Ok(folders) => folders,
            Err(error) => return Err(Box::pin(self.recover_failed_local_swap(error)).await),
        };
        #[cfg(test)]
        if self
            .database
            .directory()
            .is_some_and(|path| path.join(".test-interrupt-local-swap").is_file())
        {
            return Err(Failure::local(
                "Test interruption after the database commit",
            ));
        }
        let discard_backup = match folders.commit_local() {
            Ok(discard_backup) => discard_backup,
            Err(error) => {
                let error = Box::pin(self.recover_failed_local_swap(Failure::local(error))).await;
                Box::pin(previous.restore_local_references(&self.database, &candidate))
                    .await
                    .map_err(|restore| Failure::local(format!("{}; {restore}", error.reason)))?;
                return Err(error);
            }
        };
        let revision = candidate.catalog.revision.clone();
        let published = self.publish_reload(Arc::new(candidate), None, &[id]).await;
        if discard_backup {
            folders.finish();
        }
        published.map_err(Failure::local)?;
        Ok(serde_json::json!({ "id":id, "revision":revision }))
    }

    async fn recover_failed_local_swap(&self, error: Failure) -> Failure {
        match Box::pin(self.recover_plugin_folders()).await {
            Ok(()) => error,
            Err(restore) => Failure::local(format!("{}; {}", error.reason, restore.reason)),
        }
    }

    fn place_local_candidate(
        &self,
        id: &str,
        replacing: bool,
        previous: &Loaded,
        candidate: &Loaded,
        stage: &Path,
        undo: GrantUndo,
    ) -> Result<install::Folders, Failure> {
        let directory = self.database.directory();
        let root = &previous.catalog.plugins_folder;
        let mut folders = install::Folders::new(root, directory).map_err(Failure::local)?;
        folders
            .place_local(
                id,
                replacing,
                previous.catalog.sources.get(id).cloned(),
                stage,
                undo,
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
        let clear = change.map_or_else(|| id.into_iter().collect(), install::Change::ids);
        self.commit_reload(candidate, folders, &clear).await
    }

    async fn commit_reload(
        &mut self,
        mut candidate: crate::plugins::Loaded,
        folders: Option<&mut install::Folders>,
        clear_problems: &[&str],
    ) -> Result<Json, Error> {
        Box::pin(candidate.record_grants(&self.database, self.plugins.as_deref())).await?;
        install::persist_sources(self.database.directory(), &candidate.catalog.sources)?;
        candidate
            .catalog
            .persist_install_order(self.database.directory())?;
        self.publish_reload(Arc::new(candidate), folders, clear_problems)
            .await
    }

    async fn publish_reload(
        &mut self,
        candidate: Arc<Loaded>,
        folders: Option<&mut install::Folders>,
        clear_problems: &[&str],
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

        for id in changed
            .iter()
            .chain(removed)
            .map(String::as_str)
            .chain(clear_problems.iter().copied())
        {
            self.plugin_problems.remove(id);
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

#[cfg(test)]
#[path = "plugin_control_tests.rs"]
mod tests;
