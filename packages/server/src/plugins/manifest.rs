use super::*;

fn host_api() -> String {
    "tokamaq@^0.1".into()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub id: String,
    pub version: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "host_api")]
    pub api: String,
    #[serde(default)]
    pub depends: BTreeMap<String, String>,
    #[serde(default)]
    pub optional: BTreeMap<String, String>,
    #[serde(default)]
    pub breaks: BTreeMap<String, String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance: Option<String>,
    #[serde(default)]
    pub contributes: BTreeMap<String, Vec<Value>>,
    #[serde(default)]
    pub exports: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ServerEntry {
    pub code: String,
    pub map: String,
    pub api: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UiEntry {
    pub code: String,
    pub map: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub css: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerEntry {
    pub entry: String,
    pub code: String,
    pub map: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Entries {
    #[serde(default, rename = "runnerDb", skip_serializing_if = "Option::is_none")]
    pub runner_db: Option<ServerEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<HttpEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker: Option<WorkerEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<WorkerEntry>,
    #[serde(default)]
    pub server: Option<ServerEntry>,
    #[serde(default)]
    pub ui: Option<UiEntry>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HttpEntry {
    pub code: String,
    pub map: String,
    pub paths: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub format_version: u32,
    pub plugin: Definition,
    pub entries: Entries,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub runner_functions: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub public_runner_functions: BTreeSet<String>,
    #[serde(default)]
    pub public_functions: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub plugin_functions: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub hook_targets: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contracts: Vec<ContractDeclaration>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contract_providers: Vec<ContractRegistration>,
    pub hashes: BTreeMap<String, String>,
}

impl Definition {
    pub(crate) fn declares_access_to(&self, owner: &str) -> bool {
        self.id == owner || self.depends.contains_key(owner) || self.optional.contains_key(owner)
    }
}

impl Manifest {
    pub(super) fn read(directory: &Path) -> Result<Self, Error> {
        serde_json::from_reader(Self::open(directory)?)
            .map_err(|e| invalid(format!("Invalid plugin manifest: {e}")))
    }

    pub(super) fn open(directory: &Path) -> Result<std::io::BufReader<File>, Error> {
        let path = directory.join("manifest.json");
        if !path
            .metadata()
            .map_err(|e| invalid(e.to_string()))?
            .is_file()
        {
            return Err(invalid(format!(
                "Invalid plugin manifest: {} is not a file",
                path.display()
            )));
        }
        File::open(path)
            .map(std::io::BufReader::new)
            .map_err(|e| invalid(e.to_string()))
    }
}

impl Manifest {
    fn validate_version(&self) -> Result<(), Error> {
        if !matches!(self.format_version, 1 | 2) {
            return Err(invalid("Unsupported plugin artifact version"));
        }
        if self.format_version == 2 && self.entries.server.is_none() {
            return Err(invalid("Plugin API v2 requires a server descriptor"));
        }
        if self.entries.runner_db.is_some() == self.runner_functions.is_empty()
            || !self
                .public_runner_functions
                .is_subset(&self.runner_functions)
        {
            return Err(invalid(
                "Runner function list does not match Runner database entry",
            ));
        }
        if let Some(entry) = &self.entries.runner_db
            && (self.format_version != 2
                || entry.code != "runner-db.js"
                || entry.map != "runner-db.js.map"
                || !self
                    .entries
                    .server
                    .as_ref()
                    .is_some_and(|server| server.api == entry.api))
        {
            return Err(invalid(
                "Invalid Runner database entry; rebuild with Plugin API v2",
            ));
        }
        Ok(())
    }

    pub(super) fn validate(&self) -> Result<BTreeSet<&String>, Error> {
        self.validate_version()?;
        DataSpace::plugin(&self.plugin.id).map_err(|e| invalid(e.to_string()))?;

        if self.plugin.id == "tokamaq.host" {
            return Err(invalid("tokamaq.host is reserved for kernel metadata"));
        }
        if self.plugin.id == "auth" {
            return Err(invalid("auth is built into the server"));
        }
        Version::parse(&self.plugin.version)
            .map_err(|e| invalid(format!("Invalid plugin version: {e}")))?;

        let requirement = self
            .plugin
            .api
            .strip_prefix("tokamaq@")
            .ok_or_else(|| invalid("Host API requirement must start with tokamaq@"))?;

        let requirement = VersionReq::parse(requirement)
            .map_err(|e| invalid(format!("Invalid host API range: {e}")))?;

        if !requirement
            .matches(&Version::parse(env!("CARGO_PKG_VERSION")).expect("package version"))
        {
            return Err(invalid(format!(
                "Incompatible host API for {}",
                self.plugin.id
            )));
        }

        for map in [
            &self.plugin.depends,
            &self.plugin.optional,
            &self.plugin.breaks,
        ] {
            for (id, range) in map {
                DataSpace::plugin(id).map_err(|e| invalid(e.to_string()))?;
                VersionReq::parse(range)
                    .map_err(|e| invalid(format!("Invalid dependency range: {e}")))?;
            }
        }

        let permissions = &self.plugin.permissions;
        if permissions.iter().collect::<BTreeSet<_>>().len() != permissions.len()
            || permissions.iter().any(String::is_empty)
        {
            return Err(invalid("Invalid plugin permissions"));
        }

        if self
            .plugin
            .runtime
            .as_deref()
            .is_some_and(|v| v != "worker")
            || (self.plugin.runtime.as_deref() == Some("worker")) != self.entries.worker.is_some()
            || (self.entries.worker.is_some() && self.entries.server.is_none())
        {
            return Err(invalid(
                "Action process entry does not match the declared plugin runtime",
            ));
        }
        if let Some(http) = &self.entries.http {
            crate::http_actions::validate_paths(&http.paths).map_err(invalid)?;
        }
        self.validate_contracts()?;
        self.validate_entries()
    }

    fn validate_entries(&self) -> Result<BTreeSet<&String>, Error> {
        let mut names = BTreeSet::new();

        let backend_paths = self
            .entries
            .server
            .as_ref()
            .into_iter()
            .flat_map(|entry| [&entry.code, &entry.map, &entry.api]);

        let ui_paths = self.entries.ui.as_ref().into_iter().flat_map(|entry| {
            [&entry.code, &entry.map]
                .into_iter()
                .chain(entry.css.iter())
                .chain(entry.shell.iter())
        });

        let worker_paths = [&self.entries.worker, &self.entries.local]
            .into_iter()
            .flatten()
            .flat_map(|e| [&e.entry, &e.code, &e.map]);
        let http_paths = self
            .entries
            .http
            .iter()
            .flat_map(|entry| [&entry.code, &entry.map]);
        for name in backend_paths
            .chain(ui_paths)
            .chain(worker_paths)
            .chain(http_paths)
            // Both database bundles use the same generated reference file.
            .chain(
                self.entries
                    .runner_db
                    .iter()
                    .flat_map(|entry| [&entry.code, &entry.map]),
            )
        {
            if !names.insert(name) {
                return Err(invalid(
                    "Artifact entry paths must be distinct; UI cannot alias backend files",
                ));
            }
        }

        Ok(names)
    }
}
