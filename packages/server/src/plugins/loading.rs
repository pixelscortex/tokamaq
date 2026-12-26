use tokio::task::JoinSet;

use super::*;
use crate::{
    host::action_process::Source,
    service::{FunctionKind, InspectedBundle},
};

const ACTION_INSPECTIONS: usize = 8;

struct Prepared {
    server: Option<PreparedServer>,
}

struct PreparedServer {
    bundle: Arc<Bundle>,
    inspected: InspectedBundle,
    space: DataSpace,
    source: Option<Arc<Source>>,
    inspect_source: bool,
}

impl Prepared {
    async fn check_actions(mut self) -> Result<Self, Error> {
        if let Some(server) = &mut self.server
            && let Some(source) = &server.source
        {
            if server.inspect_source {
                source.inspect().await?;
            }
            describe_actions(&mut server.inspected, source)?;
        }
        Ok(self)
    }
}

/// The transaction bundle lists actions without their descriptions, which only
/// the action bundle holds. A tool without one is refused, as for queries.
fn describe_actions(inspected: &mut InspectedBundle, source: &Source) -> Result<(), Error> {
    for function in inspected.descriptor["functions"]
        .as_array_mut()
        .expect("inspected")
    {
        if function["kind"] != "action" {
            continue;
        }
        let name = function["name"].as_str().expect("inspected");
        match source.description(name) {
            Some(description) => function["description"] = json!(description),
            None if !source.inspected() => {
                // A platform without action support cannot offer these tools.
                function.as_object_mut().expect("inspected").remove("tool");
            }
            None if function.get("tool").is_some() => {
                return Err(invalid(format!(
                    "Tool {} needs a description on {name}",
                    function["tool"]
                )));
            }
            None => {}
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum StartupPolicy {
    Strict,
    Recover,
}

fn hook_matches_target(
    hook: &Value,
    function: FunctionKind,
    owner: &str,
    name: &str,
    target: &str,
) -> bool {
    let kind = hook
        .get("kind")
        .map_or(Some(FunctionKind::Query), FunctionKind::from_wire);
    if !matches!(
        kind,
        Some(FunctionKind::Query | FunctionKind::Mutation | FunctionKind::Action)
    ) {
        eprintln!(
            "Skipping hook {owner}/{name}: target {target} is not a query, mutation or action"
        );
    } else if kind != Some(function) {
        eprintln!("Skipping hook {owner}/{name}: target {target} has a different function kind");
    } else {
        return true;
    }
    false
}

impl Loaded {
    pub async fn load(
        catalog: Catalog,
        pool: &engine::Pool,
        policy: StartupPolicy,
    ) -> Result<Self, Error> {
        Self::load_with_policy(catalog, pool, None, policy, None).await
    }

    pub async fn load_reusing(
        catalog: Catalog,
        pool: &engine::Pool,
        previous: Option<&Self>,
        reloaded: Option<&str>,
    ) -> Result<Self, Error> {
        Self::load_with_policy(catalog, pool, previous, StartupPolicy::Strict, reloaded).await
    }

    async fn load_with_policy(
        catalog: Catalog,
        pool: &engine::Pool,
        previous: Option<&Self>,
        policy: StartupPolicy,
        reloaded: Option<&str>,
    ) -> Result<Self, Error> {
        let mut loaded = Self {
            catalog,
            targets: BTreeMap::new(),
            triggers: Default::default(),
            hooks: BTreeMap::new(),
            transaction_bundles: BTreeMap::new(),
            descriptor: Value::Null,
            catalog_text: String::new(),
            inspected: BTreeMap::new(),
            contracts: BTreeMap::new(),
            action_sources: BTreeMap::new(),
            skipped: BTreeMap::new(),
        };
        if previous.is_none() && reloaded.is_none() {
            let mut checked = Self::check_startup_actions(&loaded.catalog, pool).await?;
            for (index, id) in loaded.catalog.order.clone().into_iter().enumerate() {
                let prepared = checked.remove(&index).expect("plugin preparation result");
                loaded.apply_plugin(id, prepared, policy, previous)?;
            }
        } else {
            for id in loaded.catalog.order.clone() {
                if let Some(reason) = loaded.skipped_dependency(&id) {
                    loaded.skip(id, reason);
                    continue;
                }
                let prepared = Self::prepare_plugin(
                    &loaded.catalog,
                    &id,
                    pool,
                    previous,
                    reloaded == Some(id.as_str()),
                )
                .await;
                let prepared = match prepared {
                    Ok(prepared) => prepared.check_actions().await,
                    Err(error) => Err(error),
                };
                loaded.apply_plugin(id, prepared, policy, previous)?;
            }
        }
        loaded.remove_skipped()?;
        loaded.contracts = loop {
            match loaded.load_contracts() {
                Ok(contracts) => break contracts,
                Err(failure) => {
                    let Some(id) = failure.auth_provider.filter(|id| {
                        policy == StartupPolicy::Recover
                            || previous.is_some_and(|old| old.skipped.contains_key(id))
                    }) else {
                        return Err(failure.error);
                    };
                    // An invalid auth registration must not stop recovery or
                    // force existing devices to sign in again.
                    loaded.skip(id, failure.error.to_string());
                    loaded.skip_dependents();
                    loaded.remove_skipped()?;
                }
            }
        };
        loaded.register_hooks()?;
        loaded.update_metadata()?;
        Ok(loaded)
    }

    async fn check_startup_actions(
        catalog: &Catalog,
        pool: &engine::Pool,
    ) -> Result<BTreeMap<usize, Result<Prepared, Error>>, Error> {
        let mut checks = JoinSet::new();
        let mut ordered = BTreeMap::new();
        // Describe transactions serially through the server's pool, while
        // independent action inspections run in separate processes.
        for (index, id) in catalog.order.iter().enumerate() {
            if checks.len() == ACTION_INSPECTIONS
                && let Some(result) = checks.join_next().await
            {
                let (index, prepared) =
                    result.map_err(|error: tokio::task::JoinError| invalid(error.to_string()))?;
                ordered.insert(index, prepared);
            }

            match Self::prepare_plugin(catalog, id, pool, None, false).await {
                Ok(prepared) => {
                    checks.spawn(async move { (index, prepared.check_actions().await) });
                }
                Err(error) => {
                    ordered.insert(index, Err(error));
                }
            }
        }
        while let Some(result) = checks.join_next().await {
            let (index, prepared) = result.map_err(|error| invalid(error.to_string()))?;
            ordered.insert(index, prepared);
        }
        Ok(ordered)
    }

    async fn prepare_plugin(
        catalog: &Catalog,
        id: &str,
        pool: &engine::Pool,
        previous: Option<&Self>,
        reloaded: bool,
    ) -> Result<Prepared, Error> {
        let artifact = &catalog.plugins[id];
        let unchanged = previous.filter(|old| {
            old.catalog.plugins.get(id).is_some_and(|old| {
                old.manifest.hashes == artifact.manifest.hashes
                    && serde_json::to_value(&old.manifest).ok()
                        == serde_json::to_value(&artifact.manifest).ok()
            })
        });
        let server = if let Some(bundle) = artifact.transactions().await? {
            let cached = unchanged.and_then(|old| old.inspected.get(id));
            let inspected = match cached {
                Some(value) => value.clone(),
                None => crate::service::inspect(pool, bundle.clone()).await?,
            };
            let runner = match artifact.runner_transactions()? {
                Some(bundle) => Some(crate::service::inspect(pool, bundle).await?),
                None => None,
            };
            validate_placement(id, &artifact.manifest, &inspected, runner.as_ref())?;
            validate_exports(id, &artifact.manifest, &inspected, runner.as_ref())?;
            validate_maintenance(artifact, Some(&inspected.kinds))?;
            let space = DataSpace::plugin(id).map_err(|e| invalid(e.to_string()))?;
            let (source, inspect_source) = if inspected
                .kinds
                .values()
                .any(|kind| *kind == FunctionKind::Action)
                || inspected.descriptor["actionHooks"] == true
            {
                let prior = unchanged
                    .filter(|_| !reloaded)
                    .and_then(|old| old.action_sources.get(id));
                match prior {
                    Some(source) => (Some(source.clone()), false),
                    None => (Some(artifact.action_source(id)?), true),
                }
            } else {
                (None, false)
            };
            Some(PreparedServer {
                bundle,
                inspected,
                space,
                source,
                inspect_source,
            })
        } else {
            validate_maintenance(artifact, None)?;
            None
        };
        Ok(Prepared { server })
    }

    fn apply_plugin(
        &mut self,
        id: String,
        prepared: Result<Prepared, Error>,
        policy: StartupPolicy,
        previous: Option<&Self>,
    ) -> Result<(), Error> {
        if let Some(reason) = self.skipped_dependency(&id) {
            self.skip(id, reason);
            return Ok(());
        }

        let Prepared { server } = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                if policy == StartupPolicy::Strict
                    && !previous.is_some_and(|old| old.skipped.contains_key(&id))
                {
                    return Err(error);
                }
                self.skip(id, error.to_string());
                return Ok(());
            }
        };
        if let Some(PreparedServer {
            bundle,
            inspected,
            space,
            source,
            ..
        }) = server
        {
            for function in inspected.descriptor["functions"]
                .as_array()
                .expect("inspected")
            {
                let local_name = function["name"].as_str().expect("inspected");
                let kind = inspected.kinds[local_name];
                let name = format!("{id}/{local_name}");
                let declared_result = source
                    .as_ref()
                    .and_then(|source| source.result_validator(local_name))
                    .or_else(|| function.get("returns"));
                self.targets.insert(
                    name,
                    Target {
                        owner: id.clone(),
                        local_name: local_name.to_owned(),
                        args: Arc::new(
                            source
                                .as_ref()
                                .and_then(|source| source.validator(local_name))
                                .unwrap_or(&function["args"])
                                .clone(),
                        ),
                        result: declared_result
                            .or_else(|| inspected.descriptor["results"].get(local_name))
                            .map(|validator| Arc::new(validator.clone())),
                        derived_result_warning: declared_result.is_none().then(Arc::default),
                        points: Arc::new(
                            inspected.descriptor["points"]
                                .get(local_name)
                                .cloned()
                                .map(serde_json::from_value)
                                .transpose()
                                .map_err(|error| {
                                    invalid(format!("Invalid points for {local_name}: {error}"))
                                })?
                                .unwrap_or_default(),
                        ),
                        mutation: kind == FunctionKind::Mutation,
                        visibility: inspected.visibility[local_name],
                        kind,
                        on: serde_json::from_value(function["on"].clone()).unwrap_or_default(),
                        bundle: bundle.clone(),
                        space: space.clone(),
                    },
                );
            }
            if let Some(source) = source {
                self.action_sources.insert(id.clone(), source);
            }
            self.transaction_bundles.insert(id.clone(), bundle);
            self.inspected.insert(id.clone(), inspected);
        }
        Ok(())
    }

    pub(super) fn prune_skipped(&mut self) -> Result<(), Error> {
        if self.skipped.is_empty() {
            return Ok(());
        }
        self.remove_skipped()?;
        self.contracts = self.load_contracts().map_err(|failure| failure.error)?;
        self.register_hooks()?;
        self.update_metadata()
    }

    fn remove_skipped(&mut self) -> Result<(), Error> {
        if self.skipped.is_empty() {
            return Ok(());
        }
        let skipped = &self.skipped;
        self.catalog
            .plugins
            .retain(|id, _| !skipped.contains_key(id));
        self.catalog.order.retain(|id| !skipped.contains_key(id));
        self.catalog.update_metadata()?;
        self.targets
            .retain(|_, target| !skipped.contains_key(&target.owner));
        self.action_sources
            .retain(|id, _| !skipped.contains_key(id));
        self.inspected.retain(|id, _| !skipped.contains_key(id));
        self.transaction_bundles
            .retain(|id, _| !skipped.contains_key(id));
        Ok(())
    }

    pub(super) fn skip_dependents(&mut self) {
        for id in self.catalog.order.clone() {
            if !self.skipped.contains_key(&id)
                && let Some(reason) = self.skipped_dependency(&id)
            {
                self.skip(id, reason);
            }
        }
    }

    pub(super) fn skipped_dependency(&self, id: &str) -> Option<String> {
        let definition = &self.catalog.plugins[id].manifest.plugin;
        super::dependencies::required(definition)
            .find(|(dep, _)| self.skipped.contains_key(*dep))
            .map(|(dep, _)| format!("needs {dep}, which was skipped"))
    }

    pub(super) fn skip(&mut self, id: String, reason: String) {
        eprintln!("Skipping plugin {id}: {reason}");
        self.skipped.insert(id, reason);
    }

    fn register_hooks(&mut self) -> Result<(), Error> {
        let mut registry = BTreeMap::<String, Vec<Hook>>::new();

        for (owner, inspected) in &self.inspected {
            let mut registrations = Vec::new();
            for hooks in [
                inspected.descriptor.get("hooks"),
                self.action_sources
                    .get(owner)
                    .and_then(|source| source.hooks()),
            ]
            .into_iter()
            .flatten()
            {
                registrations.extend(
                    hooks
                        .as_array()
                        .ok_or_else(|| invalid("Expected a list of hooks"))?,
                );
            }

            for hook in registrations {
                let name = hook["name"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing hook name"))?;
                let target = hook["target"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing hook target"))?;
                let before = hook["before"]
                    .as_bool()
                    .ok_or_else(|| invalid("Invalid before stage"))?;
                let after = hook["after"]
                    .as_bool()
                    .ok_or_else(|| invalid("Invalid after stage"))?;
                if !before && !after {
                    continue;
                }
                if !target
                    .split_once('/')
                    .is_some_and(|(target_owner, _)| target_owner != owner)
                {
                    eprintln!("Skipping hook {owner}/{name}: must target another plugin");
                    continue;
                }
                let Some((function, after)) = self.hook_target(target, owner, name, after) else {
                    eprintln!("Skipping hook {owner}/{name}: target {target} is missing");
                    continue;
                };

                if !(before || after)
                    || !hook_matches_target(hook, function.kind, owner, name, target)
                {
                    continue;
                }

                if after
                    && !target.contains('#')
                    && function.result.is_none()
                    && !registry
                        .get(target)
                        .is_some_and(|hooks| hooks.iter().any(|hook| hook.after))
                {
                    eprintln!(
                        "Hook target {target} has no result validator; accepting its after-hook results"
                    );
                }
                registry.entry(target.to_owned()).or_default().push(Hook {
                    owner: owner.clone(),
                    name: name.to_owned(),
                    before,
                    after,
                });
            }
        }

        self.hooks = registry
            .into_iter()
            .map(|(name, chain)| (name, chain.into()))
            .collect();
        Ok(())
    }

    fn hook_target(
        &self,
        target: &str,
        owner: &str,
        name: &str,
        after: bool,
    ) -> Option<(&Target, bool)> {
        let Some((function, point)) = target.split_once('#') else {
            return Some((self.targets.get(target)?, after));
        };
        let function = self.targets.get(function)?;
        let point = function.points.get(point)?;
        if after && point.result.is_none() {
            eprintln!("Skipping after stage of hook {owner}/{name}: point {target} is before-only");
        }
        Some((function, after && point.result.is_some()))
    }

    fn register_triggers(&mut self) -> Result<(), Error> {
        use crate::{
            data::Table,
            host::triggers::{TableTriggers, Trigger, TriggerRegistry},
        };

        let mut registry = std::collections::HashMap::new();
        for (owner, inspected) in &self.inspected {
            let Some(triggers) = inspected.descriptor.get("triggers") else {
                continue;
            };
            let triggers = triggers
                .as_array()
                .ok_or_else(|| invalid("Expected a list of triggers"))?;
            for trigger in triggers {
                let name = trigger["name"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing trigger name"))?;
                let table = trigger["table"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing trigger table"))?;
                let (target, table) = table.rsplit_once('.').unwrap_or((owner, table));
                let qualified = format!("{target}.{table}");
                if target != owner
                    && !self.catalog.plugins[owner]
                        .manifest
                        .plugin
                        .depends
                        .contains_key(target)
                {
                    eprintln!("Skipping trigger {owner}/{name}: {target} is not in depends");
                    continue;
                }
                if !self
                    .inspected
                    .get(target)
                    .is_some_and(|entry| entry.descriptor["schema"]["tables"].get(table).is_some())
                {
                    eprintln!("Skipping trigger {owner}/{name}: table {qualified} is missing");
                    continue;
                }

                let space =
                    DataSpace::plugin(target).map_err(|error| invalid(error.to_string()))?;
                let physical = Table::new(table)
                    .and_then(|table| space.table(&table))
                    .map_err(|error| invalid(error.to_string()))?;
                registry
                    .entry(physical)
                    .or_insert_with(|| TableTriggers {
                        name: qualified,
                        space,
                        handlers: Vec::new(),
                    })
                    .handlers
                    .push(Trigger {
                        owner: owner.clone(),
                        name: name.to_owned(),
                    });
            }
        }

        self.triggers = registry
            .into_iter()
            .map(|(table, triggers)| (table, Arc::new(triggers)))
            .collect::<TriggerRegistry>();
        Ok(())
    }

    fn update_metadata(&mut self) -> Result<(), Error> {
        self.register_triggers()?;
        // Keep logical table names scoped by plugin in the aggregate metadata.
        let schemas: BTreeMap<_, _> = self
            .inspected
            .iter()
            .map(|(id, inspected)| (id, &inspected.descriptor["schema"]))
            .collect();
        let functions: Vec<_> = self
            .catalog
            .order
            .iter()
            .filter_map(|id| self.inspected.get(id).map(|inspected| (id, inspected)))
            .flat_map(|(id, inspected)| {
                client_descriptors(
                    id,
                    inspected,
                    self.catalog.plugins[id]
                        .manifest
                        .plugin
                        .maintenance
                        .as_deref(),
                )
            })
            .collect();
        let triggers: BTreeMap<_, _> = self
            .triggers
            .values()
            .map(|table| (&table.name, table.list()))
            .collect();
        self.descriptor = json!({"schema":schemas,"functions":functions,"triggers":triggers});
        self.catalog_text =
            serde_json::to_string(&self.metadata()).map_err(|e| invalid(e.to_string()))?;
        Ok(())
    }

    pub(crate) fn metadata(&self) -> Value {
        let mut metadata = self.catalog.metadata();
        metadata["problems"] = json!({});
        metadata["functions"] = self.descriptor["functions"].clone();
        metadata["schema"] = self.descriptor["schema"].clone();
        metadata["triggers"] = self.descriptor["triggers"].clone();
        for (id, reason) in &self.skipped {
            metadata["skipped"][id] = json!(reason);
            if let Some(folder) = self.catalog.folders.get(id) {
                metadata["skippedFolders"][id] = json!(folder.to_string_lossy());
            }
        }
        metadata
    }

    pub(crate) fn same_action_source(&self, previous: &Self, plugin: &str) -> bool {
        self.action_sources
            .get(plugin)
            .zip(previous.action_sources.get(plugin))
            .is_some_and(|(current, previous)| Arc::ptr_eq(current, previous))
    }

    pub(crate) fn same_plugin(&self, previous: &Self, plugin: &str) -> bool {
        self.catalog
            .plugins
            .get(plugin)
            .zip(previous.catalog.plugins.get(plugin))
            .is_some_and(|(current, previous)| {
                serde_json::to_value(&current.manifest).ok()
                    == serde_json::to_value(&previous.manifest).ok()
            })
    }

    pub(crate) fn require_permission(&self, owner: &str, permission: &str) -> Result<(), String> {
        if self
            .catalog
            .plugins
            .get(owner)
            .is_some_and(|plugin| plugin.permissions.contains(permission))
        {
            Ok(())
        } else {
            Err(format!("Plugin permission required: {permission}"))
        }
    }

    pub(crate) fn public_functions(&self, owner: &str) -> Result<Value, String> {
        self.require_permission(owner, "functions:list")?;
        let functions = self.descriptor["functions"]
            .as_array()
            .expect("public catalog");
        Ok(Value::Array(functions.iter().map(|entry| {
            let name = entry["name"].as_str().expect("public function name");
            let target = &self.targets[name];
            let mut item = json!({
                "name": name, "kind": target.kind, "args": *target.args, "visibility": "public",
            });
            if let Some(description) = entry.get("description") {
                item["description"] = description.clone();
            }
            if let Some(tool) = entry.get("tool") {
                item["tool"] = tool.clone();
            }
            if target.kind == FunctionKind::Action {
                item["on"] = json!(target.on);
            }
            item
        }).collect()))
    }

    pub(crate) fn public_target(
        &self,
        owner: &str,
        name: &str,
        note: &crate::identity::CallNote,
    ) -> Result<Target, String> {
        self.require_permission(owner, "functions:call")?;
        if !note
            .auth
            .as_ref()
            .is_some_and(crate::identity::AuthContext::is_person)
        {
            return Err("Calling a public function requires a signed-in caller".into());
        }
        self.targets
            .get(name)
            .filter(|target| self.window_callable(target))
            .cloned()
            .ok_or_else(|| "Unknown public function".into())
    }

    pub(crate) fn window_callable(&self, target: &Target) -> bool {
        target.visibility == Visibility::Public && !self.scheduler_only(target)
    }

    pub fn client_kinds(&self) -> BTreeMap<String, crate::service::FunctionKind> {
        self.targets
            .iter()
            .filter(|(_, target)| self.window_callable(target))
            .map(|(name, target)| (name.clone(), target.kind))
            .collect()
    }

    pub(super) fn scheduler_only(&self, target: &Target) -> bool {
        self.catalog.plugins[&target.owner]
            .manifest
            .plugin
            .maintenance
            .as_deref()
            == Some(&target.local_name)
    }

    pub fn target(
        &self,
        caller: &str,
        name: &str,
        writable: bool,
        contract: Option<&str>,
    ) -> Result<Target, String> {
        let target = self.action_target(caller, name, contract)?;
        target.check_transaction_kind(writable)?;
        Ok(target)
    }

    /// Actions may delegate to exported functions with the target's own grants.
    pub fn action_target(
        &self,
        caller: &str,
        name: &str,
        contract: Option<&str>,
    ) -> Result<Target, String> {
        let target = self
            .targets
            .get(name)
            .ok_or_else(|| format!("Unknown plugin function: {name}"))?;

        if self.scheduler_only(target) {
            return Err(format!("Unknown plugin function: {name}"));
        }
        if let Some(contract) = contract {
            if !self.is_contract_method(caller, contract, name) {
                return Err(format!("Unknown contract method: {name}"));
            }
        } else if !self.catalog.can_call(caller, &target.owner) {
            return Err(format!(
                "{caller} does not declare access to {}",
                target.owner
            ));
        }

        let manifest = &self.catalog.plugins[&target.owner].manifest;

        if contract.is_none() && caller != target.owner {
            let exported = manifest.plugin.exports.is_some()
                && match target.visibility {
                    Visibility::Public => manifest.public_functions.contains(&target.local_name),
                    Visibility::PluginOnly => {
                        manifest.plugin_functions.contains(&target.local_name)
                            && self.catalog.plugins[caller]
                                .manifest
                                .plugin
                                .declares_access_to(&target.owner)
                    }
                    Visibility::Internal => false,
                };
            if !exported {
                return Err(format!(
                    "{} is not exported by {}",
                    target.local_name, target.owner
                ));
            }
        }

        Ok(target.clone())
    }
}

fn client_descriptors(
    id: &str,
    inspected: &crate::service::InspectedBundle,
    maintenance: Option<&str>,
) -> Vec<Value> {
    inspected.descriptor["functions"]
        .as_array()
        .expect("inspected")
        .iter()
        .filter_map(|function| {
            let name = function["name"].as_str().expect("inspected");
            if maintenance == Some(name) || inspected.visibility[name] != Visibility::Public {
                return None;
            }
            let mut function = function.clone();
            function["name"] = format!("{id}/{name}").into();
            function["visibility"] = json!("public");
            Some(function)
        })
        .collect()
}

/// Verify both databases before activating either. Only the server bundle is
/// registered in Loaded.targets; the Runner artifact is dispatched by its hash.
fn validate_placement(
    id: &str,
    manifest: &Manifest,
    server: &InspectedBundle,
    runner: Option<&InspectedBundle>,
) -> Result<(), Error> {
    let v2 = manifest.format_version == 2;
    let schema = &server.descriptor["schema"];
    if v2 != (schema["version"] == 2)
        || (v2 && server.descriptor["placement"] != "server")
        || (!v2 && server.descriptor.get("placement").is_some())
    {
        return Err(invalid(format!(
            "Incompatible artifact and schema versions for {id}"
        )));
    }
    for function in server.descriptor["functions"]
        .as_array()
        .expect("inspected")
    {
        let Some(placement) = function.get("placement") else {
            continue;
        };
        let valid = match (function["kind"].as_str(), placement.as_str()) {
            (Some("action"), Some("runner")) => function["on"] == "caller",
            (Some("action"), Some("server")) => function["on"] == "server",
            (Some("query" | "mutation"), Some("server")) => true,
            _ => false,
        };
        if !v2 || !valid {
            return Err(invalid(format!(
                "Invalid server function placement in {id}: {} (placement={placement}, on={})",
                function["name"], function["on"]
            )));
        }
    }
    if let Some(runner) = runner {
        if runner.descriptor["placement"] != "runner"
            || runner.descriptor["schema"] != *schema
            || !manifest.runner_functions.iter().eq(runner.kinds.keys())
        {
            return Err(invalid(format!(
                "Runner database descriptor mismatch for {id}"
            )));
        }
        for function in runner.descriptor["functions"]
            .as_array()
            .expect("inspected")
        {
            let name = function["name"].as_str().expect("inspected");
            if function["placement"] != "runner"
                || runner.kinds[name] == FunctionKind::Action
                || server.kinds.contains_key(name)
                || manifest.public_runner_functions.contains(name)
                    != (runner.visibility[name] == Visibility::Public)
            {
                return Err(invalid(format!(
                    "Invalid Runner function placement or visibility: {id}/{name}"
                )));
            }
        }
    }
    if v2
        && schema["tables"]
            .as_object()
            .is_some_and(|tables| tables.values().any(|t| t.get("sync").is_some()))
        && (server.kinds.get("publication:receive") != Some(&FunctionKind::Mutation)
            || server.visibility.get("publication:receive") != Some(&Visibility::Internal))
    {
        return Err(invalid(format!(
            "Published tables in {id} require an internal publication:receive mutation"
        )));
    }
    Ok(())
}

fn validate_exports(
    id: &str,
    manifest: &Manifest,
    inspected: &crate::service::InspectedBundle,
    runner: Option<&InspectedBundle>,
) -> Result<(), Error> {
    let visibility = |name: &str| {
        inspected
            .visibility
            .get(name)
            .or_else(|| runner.and_then(|db| db.visibility.get(name)))
    };
    for name in &manifest.public_functions {
        let explanation = match visibility(name) {
            Some(Visibility::Public) => continue,
            Some(Visibility::Internal) => "is internal and cannot be exported",
            Some(Visibility::PluginOnly) => "is plugin-only and cannot be exported to windows",
            None => "is not a backend function",
        };
        return Err(invalid(format!("Function {id}/{name} {explanation}")));
    }
    for name in &manifest.plugin_functions {
        if visibility(name) != Some(&Visibility::PluginOnly) {
            return Err(invalid(format!("Missing plugin-only function {id}/{name}")));
        }
    }
    Ok(())
}

fn validate_maintenance(
    artifact: &Artifact,
    kinds: Option<&BTreeMap<String, crate::service::FunctionKind>>,
) -> Result<(), Error> {
    if let Some(name) = &artifact.manifest.plugin.maintenance
        && (artifact.manifest.public_functions.contains(name)
            || artifact.manifest.plugin_functions.contains(name)
            || kinds.and_then(|kinds| kinds.get(name))
                != Some(&crate::service::FunctionKind::Mutation))
    {
        return Err(invalid("Maintenance entry must name a private mutation"));
    }
    Ok(())
}

#[cfg(test)]
mod placement_tests {
    use super::*;

    fn descriptor(placement: &str, function: Value, visibility: Visibility) -> InspectedBundle {
        let name = function["name"].as_str().unwrap().to_owned();
        let kind = FunctionKind::from_wire(&function["kind"]).unwrap();
        InspectedBundle {
            descriptor: json!({"placement":placement,"schema":{"version":2,"tables":{}}, "functions":[function]}),
            kinds: BTreeMap::from([(name.clone(), kind)]),
            visibility: BTreeMap::from([(name, visibility)]),
        }
    }

    #[test]
    fn runner_manifest_must_match_the_inspected_partitions() {
        let mut manifest: Manifest = serde_json::from_value(json!({
            "formatVersion":2, "plugin":{"id":"fixture","version":"1.0.0"}, "hashes":{},
            "entries":{
                "server":{"code":"bundle.js","map":"bundle.js.map","api":"api.ts"},
                "runnerDb":{"code":"runner-db.js","map":"runner-db.js.map","api":"api.ts"}
            },
            "runnerFunctions":["local:read"],"publicRunnerFunctions":["local:read"]
        }))
        .unwrap();
        assert!(manifest.validate().is_ok());
        let mut server = descriptor(
            "server",
            json!({"name":"thread:list","kind":"query","placement":"server"}),
            Visibility::Public,
        );
        let mut runner = descriptor(
            "runner",
            json!({"name":"local:read","kind":"query","placement":"runner"}),
            Visibility::Public,
        );
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_ok());
        manifest.format_version = 1;
        assert!(manifest.validate().is_err());
        manifest.format_version = 2;
        runner
            .visibility
            .insert("local:read".into(), Visibility::Internal);
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_err());
        runner
            .visibility
            .insert("local:read".into(), Visibility::Public);
        server.descriptor["functions"][0]["placement"] = json!("runner");
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_err());
        server.descriptor["functions"][0]["placement"] = json!("server");
        server.descriptor["schema"]["tables"]["replies"] = json!({"placement":"runner","sync":{}});
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_err());
        runner.descriptor["schema"] = server.descriptor["schema"].clone();
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_err());
        server
            .kinds
            .insert("publication:receive".into(), FunctionKind::Mutation);
        server
            .visibility
            .insert("publication:receive".into(), Visibility::Internal);
        assert!(validate_placement("fixture", &manifest, &server, Some(&runner)).is_ok());
    }
}
