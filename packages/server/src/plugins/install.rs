//! Move folders on the plugins volume and keep the old builds until reload commits.

use super::{
    Artifact, Catalog, Manifest, catalog, grants::GrantUndo, invalid, release::manifest_hash,
};
use crate::Error;
use crate::data::Database;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, BufReader, Read},
    path::{Component, Path, PathBuf},
};

const STAGE_PREFIX: &str = ".install-";
const BACKUP_PREFIX: &str = ".plugin-backup-";
const JOURNAL_FILE: &str = ".plugin-swap.json";
const TEMP_SUFFIX_LEN: usize = 6;
const LOCAL_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
const SOURCES_FILE: &str = "plugin-sources.json";

pub(crate) type Sources = BTreeMap<String, Source>;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    pub repo: String,
    pub release: String,
    pub sha256: String,
    pub manifest_sha256: String,
}

impl Source {
    pub fn public(&self) -> Value {
        json!({"repo": self.repo, "release": self.release})
    }

    pub fn matches_manifest(&self, folder: &Path) -> bool {
        manifest_hash(folder).is_ok_and(|hash| hash == self.manifest_sha256)
    }
}

pub(crate) fn read_sources(directory: Option<&Path>) -> Result<Sources, Error> {
    let Some(directory) = directory else {
        return Ok(Sources::new());
    };
    match File::open(directory.join(SOURCES_FILE)) {
        Ok(file) => serde_json::from_reader(BufReader::new(file))
            .map_err(|error| invalid(format!("Read plugin sources: {error}"))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Sources::new()),
        Err(error) => Err(invalid(format!("Read plugin sources: {error}"))),
    }
}

pub(crate) fn persist_sources(directory: Option<&Path>, sources: &Sources) -> Result<(), Error> {
    let Some(directory) = directory else {
        return Ok(());
    };
    if read_sources(Some(directory))? == *sources {
        return Ok(());
    }
    let failure = |error: &dyn std::fmt::Display| invalid(format!("Save plugin sources: {error}"));
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| failure(&error))?;
    serde_json::to_writer(&file, sources).map_err(|error| failure(&error))?;
    file.as_file().sync_all().map_err(|error| failure(&error))?;
    file.persist(directory.join(SOURCES_FILE))
        .map_err(|error| failure(&error))?;
    Ok(())
}

pub(crate) struct Build {
    pub stage: tempfile::TempDir,
    pub source: Source,
}

pub(crate) enum Change {
    Install(BTreeMap<String, Build>),
    Remove(BTreeSet<String>),
}

impl Change {
    pub fn ids(&self) -> Vec<&str> {
        match self {
            Self::Install(builds) => builds.keys().map(String::as_str).collect(),
            Self::Remove(ids) => ids.iter().map(String::as_str).collect(),
        }
    }

    pub fn sources(&self, previous: &Sources) -> Sources {
        let mut sources = previous.clone();
        match self {
            Self::Install(builds) => sources.extend(
                builds
                    .iter()
                    .map(|(id, build)| (id.clone(), build.source.clone())),
            ),
            Self::Remove(ids) => sources.retain(|id, _| !ids.contains(id)),
        }
        sources
    }

    pub fn skips(&self, id: &str) -> bool {
        matches!(self, Self::Remove(ids) if ids.contains(id))
    }

    pub fn check(
        &self,
        catalog: &Catalog,
        skipped: &BTreeMap<String, String>,
    ) -> Result<(), Error> {
        match self {
            Self::Install(builds) => {
                for (id, build) in builds {
                    if !catalog.plugins.contains_key(id)
                        || catalog.public_source(id).is_none()
                        || catalog.sources.get(id) != Some(&build.source)
                    {
                        let reason = skipped
                            .get(id)
                            .map(String::as_str)
                            .or_else(|| catalog.scan_skip_reason(id))
                            .unwrap_or("the release build was not selected by the catalog");
                        return Err(invalid(format!("{id}: {reason}")));
                    }
                }
            }
            Self::Remove(ids) => {
                for id in ids {
                    if catalog.plugins.contains_key(id) {
                        return Err(invalid(format!("Plugin {id} is still installed")));
                    }
                }
            }
        }
        Ok(())
    }

    pub fn plan<'a>(&'a self, root: &Path, catalog: &Catalog) -> Result<Plan<'a>, Error> {
        if catalog::artifact_directory(root).is_some()
            || catalog.folders.values().any(|folder| folder == root)
        {
            return Err(invalid(
                "Plugin management requires a folder of plugin builds",
            ));
        }
        let Installed {
            mut folders,
            dependencies,
        } = Installed::read(root, catalog)?;
        let mut plan = Plan {
            backups: BTreeSet::new(),
            builds: Vec::new(),
        };
        match self {
            Self::Install(builds) => {
                for (id, build) in builds {
                    let target = root.join(id);
                    if check_target(&target, id, &folders, false)? {
                        check_release_permissions(id, catalog, &target, build.stage.path())?;
                        plan.backups.insert(target.clone());
                    }
                    plan.builds.push((target, &build.stage));
                }
            }
            Self::Remove(ids) => {
                for id in ids {
                    let dependents: Vec<_> = dependencies
                        .iter()
                        .filter(|(other, deps)| !ids.contains(*other) && deps.contains(id))
                        .map(|(other, _)| other.as_str())
                        .collect();
                    if !dependents.is_empty() {
                        return Err(invalid(format!(
                            "Cannot remove {id}; required by {}",
                            dependents.join(", ")
                        )));
                    }
                    let folders = folders
                        .remove(id)
                        .ok_or_else(|| invalid(format!("Plugin is not installed: {id}")))?;
                    plan.backups.extend(folders);
                }
            }
        }
        Ok(plan)
    }
}

fn check_release_permissions(
    id: &str,
    catalog: &Catalog,
    target: &Path,
    stage: &Path,
) -> Result<(), Error> {
    let installed;
    let previous = if let Some(active) = catalog.plugins.get(id) {
        &active.manifest
    } else {
        installed = Manifest::read(target)?;
        &installed
    };
    let candidate = Manifest::read(stage)?;
    let added: Vec<_> = ["functions:call", super::CALLER_GRANT_PERMISSION]
        .into_iter()
        .filter(|permission| {
            let declares = |manifest: &Manifest| {
                manifest
                    .plugin
                    .permissions
                    .iter()
                    .any(|entry| entry == permission)
            };
            declares(&candidate) && !declares(previous)
        })
        .collect();
    if added.is_empty() {
        return Ok(());
    }
    Err(invalid(format!(
        "{id}: release upgrade requires approval for added permissions: {}. This installer cannot approve added permissions",
        added.join(", ")
    )))
}

fn check_target(
    target: &Path,
    id: &str,
    folders: &BTreeMap<String, BTreeSet<PathBuf>>,
    local: bool,
) -> Result<bool, Error> {
    let target_exists = exists(target)?;
    let other_folder = folders
        .get(id)
        .is_some_and(|paths| paths.iter().any(|path| path != target));
    if other_folder
        || (target_exists
            && (!target.symlink_metadata().is_ok_and(|m| m.is_dir())
                || exists(&target.join("package.json"))?
                || catalog::artifact_directory(target).as_deref() != Some(target)
                || if local {
                    !Manifest::read(target).is_ok_and(|manifest| manifest.plugin.id == id)
                } else {
                    !Artifact::read(target).is_ok_and(|artifact| artifact.manifest.plugin.id == id)
                }))
    {
        return Err(invalid(format!(
            "{id} is installed from a project folder; remove it by hand first"
        )));
    }
    Ok(target_exists)
}

pub(crate) struct LocalBuild {
    pub artifact: std::sync::Arc<Artifact>,
    pub staged: tempfile::TempDir,
    pub replacing: bool,
}

pub(crate) type LocalPreparation = Result<LocalBuild, (Option<String>, super::release::Failure)>;

impl LocalBuild {
    pub(crate) fn prepare(folder: &Path, catalog: &Catalog) -> LocalPreparation {
        use super::release::{self, Failure};
        let manifest = local_manifest(folder).map_err(|(id, error)| {
            if id
                .as_ref()
                .is_some_and(|id| release::valid_id(id) && !release::built_in(id))
            {
                (id, Failure::release(error.to_string()))
            } else {
                (None, Failure::input(error.to_string()))
            }
        })?;
        let id = manifest.plugin.id.clone();
        if !release::valid_id(&id) || release::built_in(&id) {
            return Err((
                None,
                Failure::input(format!("Invalid or built-in plugin ID: {id}")),
            ));
        }
        let artifact = Artifact::read_local(folder, manifest)
            .map_err(|error| (Some(id.clone()), Failure::release(error.to_string())))?;
        let replacing = check_local_target(catalog, &id)
            .map_err(|error| (Some(id.clone()), Failure::release(error.to_string())))?;
        let staged = stage(&catalog.plugins_folder)
            .map_err(|error| (Some(id.clone()), Failure::local(error)))?;
        artifact
            .write_local_build(staged.path())
            .map_err(|error| (Some(id), Failure::local(error)))?;
        Ok(Self {
            artifact: std::sync::Arc::new(artifact),
            staged,
            replacing,
        })
    }
}

fn local_manifest(folder: &Path) -> Result<Manifest, (Option<String>, Error)> {
    if !folder.is_absolute() {
        return Err((
            None,
            invalid("Expected an absolute path to the built plugin folder"),
        ));
    }
    let root = folder
        .canonicalize()
        .map_err(|error| (None, invalid(error.to_string())))?;
    let file = super::assets::open_local_asset(&root, &root.join("manifest.json"))
        .map_err(|error| (None, error))?;
    let mut bytes = Vec::new();
    file.take(LOCAL_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| (None, invalid(error.to_string())))?;
    if bytes.len() as u64 > LOCAL_MANIFEST_BYTES {
        return Err((None, invalid("Local plugin manifest exceeds 4 MiB")));
    }
    serde_json::from_slice(&bytes).map_err(|error| {
        let id = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value["plugin"]["id"].as_str().map(str::to_owned));
        (id, invalid(format!("Invalid plugin manifest: {error}")))
    })
}

fn check_local_target(catalog: &Catalog, id: &str) -> Result<bool, Error> {
    let root = &catalog.plugins_folder;
    if catalog::artifact_directory(root).is_some()
        || catalog.folders.values().any(|folder| folder == root)
    {
        return Err(invalid(
            "Plugin management requires a folder of plugin builds",
        ));
    }
    let installed = Installed::read(root, catalog)?;
    check_target(&root.join(id), id, &installed.folders, true)
}

struct Installed {
    folders: BTreeMap<String, BTreeSet<PathBuf>>,
    dependencies: BTreeMap<String, BTreeSet<String>>,
}

impl Installed {
    fn read(root: &Path, catalog: &Catalog) -> Result<Self, Error> {
        let mut folders = BTreeMap::<String, BTreeSet<PathBuf>>::new();
        let mut dependencies = BTreeMap::<String, BTreeSet<String>>::new();
        let mut known_folders = BTreeSet::new();
        // Include skipped and duplicate builds when checking what is on disk.
        for folder in catalog::plugin_folders(root, false)? {
            if let Some(artifact) = catalog::artifact_directory(&folder)
                && let Ok(manifest) = Manifest::read(&artifact)
            {
                let plugin = manifest.plugin;
                dependencies
                    .entry(plugin.id.clone())
                    .or_default()
                    .extend(plugin.depends.into_keys());
                folders
                    .entry(plugin.id.clone())
                    .or_default()
                    .insert(folder.clone());
                known_folders.insert(folder);
            }
        }
        for (id, artifact) in &catalog.plugins {
            dependencies
                .entry(id.clone())
                .or_default()
                .extend(artifact.manifest.plugin.depends.keys().cloned());
            let folder = &catalog.folders[id];
            if !known_folders.contains(folder) && exists(folder)? {
                folders
                    .entry(id.clone())
                    .or_default()
                    .insert(folder.clone());
            }
        }
        Ok(Self {
            folders,
            dependencies,
        })
    }
}

pub(crate) struct Plan<'a> {
    backups: BTreeSet<PathBuf>,
    builds: Vec<(PathBuf, &'a tempfile::TempDir)>,
}

impl Plan<'_> {
    pub fn apply(self, transaction: &mut Folders) -> io::Result<()> {
        transaction.record(&self.backups, None)?;
        for folder in self.backups {
            transaction.back_up(folder)?;
        }
        for (target, stage) in self.builds {
            transaction.place(stage.path(), target)?;
        }
        transaction.sync()
    }
}

pub(crate) fn stage(root: &Path) -> io::Result<tempfile::TempDir> {
    temp_folder(root, STAGE_PREFIX)
}

fn temp_folder(root: &Path, prefix: &str) -> io::Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix(prefix)
        .rand_bytes(TEMP_SUFFIX_LEN)
        .tempdir_in(root)
}

#[derive(Deserialize, Serialize)]
struct Journal {
    root: PathBuf,
    backup: PathBuf,
    originals: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local: Option<LocalSwap>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct LocalSwap {
    id: String,
    source: Option<Source>,
    order: Vec<String>,
    #[serde(default)]
    undo: GrantUndo,
}

fn journal_path(root: &Path, directory: Option<&Path>) -> PathBuf {
    directory.unwrap_or(root).join(JOURNAL_FILE)
}

fn is_temp_name(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == TEMP_SUFFIX_LEN && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

fn is_child(path: &Path) -> bool {
    let mut components = path.components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

pub(crate) async fn recover(root: &Path, database: &Database) -> io::Result<()> {
    let directory = database.directory();
    let root = std::path::absolute(root)?;
    let path = journal_path(&root, directory);
    match File::open(&path) {
        Ok(file) => {
            let journal: Journal = serde_json::from_reader(BufReader::new(file))?;
            if journal.root != root
                || !journal
                    .backup
                    .to_str()
                    .is_some_and(|name| is_temp_name(name, BACKUP_PREFIX))
                || !journal.originals.iter().all(|name| is_child(name))
                || journal.local.as_ref().is_some_and(|local| {
                    !super::release::valid_id(&local.id)
                        || super::release::built_in(&local.id)
                        || !is_child(Path::new(&local.id))
                        || (!journal.originals.is_empty()
                            && journal.originals != [PathBuf::from(&local.id)])
                })
            {
                return Err(io::Error::other("Invalid plugin swap journal"));
            }
            let backup = root.join(journal.backup);
            if let Some(local) = &journal.local {
                let target = root.join(&local.id);
                // Once the old folder is backed up, the live path (if any)
                // holds the uncommitted candidate. A retry after restoring the
                // old folder sees no backup and leaves that folder alone.
                if (journal.originals.is_empty() || path_exists(&backup.join("old-0"))?)
                    && path_exists(&target)?
                {
                    fs::rename(target, backup.join("aborted-local"))?;
                }
            }
            for (index, original) in journal.originals.iter().enumerate() {
                let target = root.join(original);
                let saved = backup.join(format!("old-{index}"));
                if !path_exists(&target)? && path_exists(&saved)? {
                    fs::rename(saved, target)?;
                }
            }
            if path_exists(&backup)? {
                sync_dir(&backup)?;
            }
            sync_dir(&root)?;
            if let Some(local) = &journal.local {
                Box::pin(local.undo.restore(database))
                    .await
                    .map_err(io::Error::other)?;
                let mut sources = read_sources(directory).map_err(io::Error::other)?;
                match &local.source {
                    Some(source) => sources.insert(local.id.clone(), source.clone()),
                    None => sources.remove(&local.id),
                };
                persist_sources(directory, &sources).map_err(io::Error::other)?;
                catalog::persist_install_order(directory, &local.order)
                    .map_err(io::Error::other)?;
            }
            clear_journal(&path)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    // The edit lease excludes active staging. These namespaces are reserved
    // for our temporary folders, including leftovers from before journaling.
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_str().is_some_and(|name| {
            is_temp_name(name, STAGE_PREFIX) || is_temp_name(name, BACKUP_PREFIX)
        }) && entry.file_type()?.is_dir()
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

pub(crate) struct Folders {
    root: PathBuf,
    journal: PathBuf,
    metadata: Option<PathBuf>,
    backup: PathBuf,
    recorded: bool,
    old: Vec<(PathBuf, PathBuf)>,
    placed: Vec<PathBuf>,
}

impl Folders {
    pub fn new(root: &Path, directory: Option<&Path>) -> io::Result<Self> {
        // Recovery owns the backup if execution stops before commit/restore.
        let backup = temp_folder(root, BACKUP_PREFIX)?.keep();
        Ok(Self {
            root: root.to_owned(),
            journal: journal_path(root, directory),
            metadata: directory.map(Path::to_owned),
            backup,
            recorded: false,
            old: Vec::new(),
            placed: Vec::new(),
        })
    }

    pub fn place_local(
        &mut self,
        id: &str,
        replacing: bool,
        source: Option<Source>,
        stage: &Path,
        undo: GrantUndo,
    ) -> io::Result<()> {
        let target = self.root.join(id);
        let originals = if replacing {
            BTreeSet::from([target.clone()])
        } else {
            BTreeSet::new()
        };
        let order =
            catalog::read_install_order(self.metadata.as_deref()).map_err(io::Error::other)?;
        self.record(
            &originals,
            Some(LocalSwap {
                id: id.into(),
                source,
                order,
                undo,
            }),
        )?;
        if replacing {
            self.back_up(target.clone())?;
        }
        self.place(stage, target)?;
        self.sync()
    }

    fn record(
        &mut self,
        originals: &BTreeSet<PathBuf>,
        local: Option<LocalSwap>,
    ) -> io::Result<()> {
        let child_name = |path: &Path| {
            path.strip_prefix(&self.root)
                .ok()
                .filter(|name| is_child(name))
                .map(Path::to_owned)
                .ok_or_else(|| io::Error::other("Plugin swap path must be a direct child"))
        };
        let journal = Journal {
            root: self.root.clone(),
            backup: child_name(&self.backup)?,
            originals: originals
                .iter()
                .map(|path| child_name(path))
                .collect::<io::Result<_>>()?,
            local,
        };
        sync_dir(&self.root)?;
        let directory = parent(&self.journal);
        let file = tempfile::NamedTempFile::new_in(directory)?;
        serde_json::to_writer(&file, &journal)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(&self.journal)?;
        self.recorded = true;
        sync_dir(directory)
    }

    fn back_up(&mut self, original: PathBuf) -> io::Result<()> {
        let saved = self.backup.join(format!("old-{}", self.old.len()));
        fs::rename(&original, &saved)?;
        self.old.push((original, saved));
        self.sync()
    }

    fn place(&mut self, stage: &Path, target: PathBuf) -> io::Result<()> {
        fs::rename(stage, &target)?;
        self.placed.push(target);
        Ok(())
    }

    fn sync(&self) -> io::Result<()> {
        sync_dir(&self.backup)?;
        sync_dir(&self.root)
    }

    pub fn commit(&mut self) {
        if self.recorded
            && let Err(error) = clear_journal(&self.journal)
        {
            eprintln!("Could not clear plugin swap journal: {error}");
        }
        self.recorded = false;
    }

    pub fn commit_local(&mut self) -> io::Result<bool> {
        let directory = parent(&self.journal);
        sync_dir(directory)?;
        fs::remove_file(&self.journal)?;
        self.recorded = false;
        match sync_dir(directory) {
            Ok(()) => Ok(true),
            Err(error) => {
                // Keep the backup if startup might still see the journal.
                eprintln!("Could not sync local plugin swap journal directory: {error}");
                Ok(false)
            }
        }
    }

    pub fn finish(self) {
        if let Err(error) = fs::remove_dir_all(self.backup) {
            eprintln!("Could not discard previous plugin builds: {error}");
        }
    }

    pub fn restore(mut self) -> io::Result<()> {
        let mut errors = Vec::new();
        for (index, target) in self.placed.drain(..).enumerate() {
            if let Err(error) = fs::rename(target, self.backup.join(format!("new-{index}"))) {
                errors.push(error.to_string());
            }
        }
        for (original, saved) in self.old.drain(..).rev() {
            if let Err(error) = fs::rename(saved, original) {
                errors.push(error.to_string());
            }
        }
        if let Err(error) = self.sync() {
            errors.push(error.to_string());
        }
        if !errors.is_empty() {
            return Err(io::Error::other(format!(
                "Restore plugin folders from {}: {}",
                self.backup.display(),
                errors.join("; ")
            )));
        }
        self.commit();
        self.finish();
        Ok(())
    }
}

fn clear_journal(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => sync_dir(parent(path)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

#[cfg(unix)]
pub(super) fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

#[cfg(not(unix))]
pub(super) fn sync_dir(_path: &Path) -> io::Result<()> {
    Ok(())
}

fn path_exists(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn exists(path: &Path) -> Result<bool, Error> {
    path_exists(path).map_err(|error| invalid(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_unfinished_swap_keeps_a_journal_and_restores_the_missing_folder() {
        let plugins = tempfile::tempdir().unwrap();
        let private = tempfile::tempdir().unwrap();
        let mut database = Database::open(crate::data::Storage::Disk(private.path().join("db")))
            .await
            .unwrap();
        let old = plugins.path().join("example");
        fs::create_dir(&old).unwrap();
        fs::write(old.join("marker"), "previous build").unwrap();

        let mut transaction = Folders::new(plugins.path(), Some(private.path())).unwrap();
        transaction
            .record(&BTreeSet::from([old.clone()]), None)
            .unwrap();
        transaction.back_up(old.clone()).unwrap();
        drop(transaction);

        assert!(private.path().join(JOURNAL_FILE).is_file());
        assert!(!old.exists());
        recover(plugins.path(), &database).await.unwrap();
        assert_eq!(
            fs::read_to_string(old.join("marker")).unwrap(),
            "previous build"
        );
        assert_eq!(fs::read_dir(plugins.path()).unwrap().count(), 1);
        assert!(!private.path().join(JOURNAL_FILE).exists());
        database.close().await.unwrap();
    }
}
