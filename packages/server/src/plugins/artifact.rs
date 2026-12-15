use super::*;

pub(super) const TRANSACTIONS: &str = "transactions.js";
pub(super) const TRANSACTIONS_MAP: &str = "transactions.js.map";

impl Artifact {
    /// Only the verified Runner database bundle is deliverable over the relay.
    pub(crate) fn runner_db_asset(&self) -> Option<Arc<Asset>> {
        let entry = self.manifest.entries.runner_db.as_ref()?;
        self.assets.get(&entry.code).cloned()
    }

    pub(super) fn runner_transactions(&self) -> Result<Option<Arc<Bundle>>, Error> {
        let Some(entry) = &self.manifest.entries.runner_db else {
            return Ok(None);
        };
        let source = self.assets[&entry.code].backend_text(&entry.code)?;
        let map = self.assets[&entry.map].backend_text(&entry.map)?;
        Bundle::new(source, Some(&map))
            .map(|bundle| Some(Arc::new(bundle)))
            .map_err(|error| invalid(error.to_string()))
    }

    pub fn read(directory: &Path) -> Result<Self, Error> {
        Self::read_reusing(directory, Manifest::read(directory)?, None)
    }

    pub(crate) fn read_reusing(
        directory: &Path,
        manifest: Manifest,
        previous: Option<&Artifact>,
    ) -> Result<Self, Error> {
        Self::read_with_budget(directory, manifest, previous, None)
    }

    pub(crate) fn read_local(directory: &Path, manifest: Manifest) -> Result<Self, Error> {
        Self::read_with_budget(directory, manifest, None, Some(Default::default()))
    }

    fn read_with_budget(
        directory: &Path,
        manifest: Manifest,
        previous: Option<&Artifact>,
        mut budget: Option<super::assets::LocalAssetBudget>,
    ) -> Result<Self, Error> {
        let root = directory
            .canonicalize()
            .map_err(|e| invalid(e.to_string()))?;

        let names = manifest.validate()?;
        let transactions = [TRANSACTIONS, TRANSACTIONS_MAP];
        if manifest.hashes.contains_key(TRANSACTIONS)
            != manifest.hashes.contains_key(TRANSACTIONS_MAP)
        {
            let missing = if manifest.hashes.contains_key(TRANSACTIONS) {
                TRANSACTIONS_MAP
            } else {
                TRANSACTIONS
            };
            return Err(invalid(format!(
                "Incomplete transaction bundle: no hash for {missing}; rebuild this plugin"
            )));
        }

        let mut read_asset = |name: &str, whole_backend| {
            asset(
                &root,
                name,
                &manifest.hashes,
                previous,
                whole_backend,
                budget.as_mut(),
            )
        };
        let mut assets = BTreeMap::new();

        for name in names {
            #[cfg(not(feature = "local-runtime"))]
            if omit_runner_asset(&manifest, name)? {
                continue;
            }

            let whole_backend = manifest
                .entries
                .server
                .iter()
                .chain(manifest.entries.runner_db.iter())
                .any(|entry| name == &entry.code || name == &entry.map)
                || manifest
                    .entries
                    .http
                    .as_ref()
                    .is_some_and(|entry| name == &entry.code || name == &entry.map);
            assets.insert(name.clone(), read_asset(name, whole_backend)?);
        }

        if manifest.hashes.contains_key(TRANSACTIONS) {
            for name in transactions {
                assets.insert(name.to_owned(), read_asset(name, true)?);
            }
        }

        let bundle = manifest
            .entries
            .server
            .as_ref()
            .map(|entry| {
                if let Some(previous) = previous
                    && let Some(old) = &previous.manifest.entries.server
                    && old.code == entry.code
                    && old.map == entry.map
                    && manifest.hashes.get(&entry.code) == previous.manifest.hashes.get(&old.code)
                    && manifest.hashes.get(&entry.map) == previous.manifest.hashes.get(&old.map)
                {
                    return Ok(previous.bundle.clone().expect("backend bundle"));
                }

                let source = assets[&entry.code].backend_text(&entry.code)?;

                let map = assets[&entry.map].backend_text(&entry.map)?;
                Bundle::new(source, Some(&map))
                    .map(Arc::new)
                    .map_err(|e| invalid(e.to_string()))
            })
            .transpose()?;

        let permissions = manifest.plugin.permissions.iter().cloned().collect();

        Ok(Self {
            manifest,
            bundle,
            assets,
            permissions,
            http_slots: Arc::default(),
        })
    }

    pub(crate) fn write_local_build(&self, directory: &Path) -> Result<(), Error> {
        let save = |error: std::io::Error| invalid(format!("Stage local build: {error}"));
        // Install the very bytes that passed validation, even if a build in
        // the source folder publishes new files while the request is running.
        let mut directories = BTreeSet::from([directory.to_owned()]);
        for (name, asset) in &self.assets {
            let path = directory.join(super::assets::relative_asset_path(name)?);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(save)?;
                directories.extend(
                    parent
                        .ancestors()
                        .take_while(|path| *path != directory)
                        .map(Path::to_owned),
                );
            }
            let mut source = File::open(asset.path()).map_err(save)?;
            let mut destination = File::create(path).map_err(save)?;
            std::io::copy(&mut source, &mut destination).map_err(save)?;
            destination.sync_all().map_err(save)?;
        }
        let manifest = File::create(directory.join("manifest.json")).map_err(save)?;
        serde_json::to_writer(&manifest, &self.manifest)
            .map_err(|error| invalid(format!("Stage local manifest: {error}")))?;
        manifest.sync_all().map_err(save)?;
        for directory in directories.into_iter().rev() {
            super::install::sync_dir(&directory).map_err(save)?;
        }
        Ok(())
    }

    pub(super) async fn transactions(&self) -> Result<Option<Arc<Bundle>>, Error> {
        if let (Some(code), Some(map)) = (
            self.assets.get(TRANSACTIONS),
            self.assets.get(TRANSACTIONS_MAP),
        ) {
            return Bundle::new(
                code.backend_text(TRANSACTIONS)?,
                Some(&map.backend_text(TRANSACTIONS_MAP)?),
            )
            .map(|bundle| Some(Arc::new(bundle)))
            .map_err(|error| invalid(error.to_string()));
        }
        if tokamaq_worker::require_plugin_platform(std::env::consts::OS).is_ok()
            && let Some(entry) = self.manifest.entries.server.as_ref()
            && self.manifest.entries.worker.is_none()
            && crate::host::action_process::inspect_legacy(self.assets[&entry.code].path())
                .await
                .map_err(invalid)?
        {
            return Err(invalid(
                "QuickJS actions require a transaction bundle; rebuild this plugin",
            ));
        }
        Ok(self.bundle.clone())
    }

    pub(super) fn action_source(
        &self,
        id: &str,
    ) -> Result<Arc<crate::host::action_process::Source>, Error> {
        let (code, bundle, worker_entry) = if let Some(entry) = &self.manifest.entries.worker {
            let source = self.assets[&entry.code].backend_text(&entry.code)?;
            let map = self.assets[&entry.map].backend_text(&entry.map)?;
            let bundle =
                Bundle::new(source, Some(&map)).map_err(|error| invalid(error.to_string()))?;
            (self.assets[&entry.code].clone(), Arc::new(bundle), true)
        } else {
            let entry = self
                .manifest
                .entries
                .server
                .as_ref()
                .ok_or_else(|| invalid("Missing server action bundle"))?;
            let bundle = self
                .bundle
                .clone()
                .ok_or_else(|| invalid("Missing server action bundle"))?;
            (self.assets[&entry.code].clone(), bundle, false)
        };
        Ok(crate::host::action_process::Source::plugin(
            id,
            code,
            bundle,
            worker_entry,
        ))
    }

    pub(crate) fn http_action(&self, path: &str) -> Option<crate::http_actions::Route> {
        let entry = self.manifest.entries.http.as_ref()?;
        let (pattern, params) = crate::http_actions::match_path(&entry.paths, path)?;
        Some(crate::http_actions::Route {
            code: self.assets.get(&entry.code)?.clone(),
            pattern: pattern.to_owned(),
            params,
            slots: self.http_slots.clone(),
            permissions: self
                .permissions
                .iter()
                .filter(|permission| permission.starts_with("net:"))
                .cloned()
                .collect(),
        })
    }

    /// Only explicitly declared UI files are downloadable. No arbitrary paths,
    /// server source, credentials or on-disk files can be fetched by this method.
    pub fn ui_asset(&self, name: &str) -> Option<Arc<Asset>> {
        let ui = self.manifest.entries.ui.as_ref()?;
        [&ui.code, &ui.map]
            .into_iter()
            .chain(ui.css.iter())
            .chain(ui.shell.iter())
            .any(|file| file.as_str() == name)
            .then(|| self.assets.get(name).cloned())
            .flatten()
    }
}

#[cfg(not(feature = "local-runtime"))]
fn omit_runner_asset(manifest: &Manifest, name: &str) -> Result<bool, Error> {
    let entries = &manifest.entries;
    let runner_only = entries.local.as_ref().is_some_and(|local| {
        [
            local.entry.as_str(),
            local.code.as_str(),
            local.map.as_str(),
        ]
        .contains(&name)
    }) || entries
        .worker
        .as_ref()
        .is_some_and(|worker| worker.entry == name);
    if runner_only {
        // The Runner still needs the original build ID and hashes to match its
        // own installation. The Server needs only this metadata.
        super::assets::relative_asset_path(name)?;
        if !manifest.hashes.get(name).is_some_and(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            return Err(invalid(format!(
                "Missing or invalid hash for {name}; rebuild it"
            )));
        }
    }
    Ok(runner_only)
}
