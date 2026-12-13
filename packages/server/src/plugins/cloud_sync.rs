//! Durable cloud plugin bundle persistence via remote SurrealDB metadata and
//! the workspace-scoped Storage Broker (Tigris/R2/S3). Keeps workspace compute
//! nodes stateless across auto-stop/auto-wake and container image upgrades.

use crate::{data::RemoteSync, plugins::install, storage::StorageBroker};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

const HOST_PLUGINS_KEY: &str = "plugins_v1";

#[derive(Default, Serialize, Deserialize)]
struct CloudPluginsState {
    #[serde(default)]
    plugins: Vec<CloudPluginBundle>,
    #[serde(default)]
    sources: install::Sources,
}

#[derive(Clone, Serialize, Deserialize)]
struct CloudPluginBundle {
    id: String,
    object_id: String,
    sha256: String,
    size: u64,
}

pub(crate) async fn hydrate(
    root: &Path,
    remote: &RemoteSync,
    broker: &StorageBroker,
) -> io::Result<install::Sources> {
    let Some(raw) = remote
        .get_host_blob(HOST_PLUGINS_KEY)
        .await
        .map_err(io::Error::other)?
    else {
        return Ok(install::Sources::new());
    };
    let state: CloudPluginsState = serde_json::from_value(raw).map_err(io::Error::other)?;
    if state.plugins.is_empty() {
        return Ok(state.sources);
    }
    fs::create_dir_all(root)?;
    for bundle in &state.plugins {
        if !valid_plugin_folder_name(&bundle.id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Invalid cloud plugin id: {}", bundle.id),
            ));
        }
        let target = root.join(&bundle.id);
        if target.exists() {
            continue;
        }
        let bytes = broker.read_range(&bundle.object_id, 0, bundle.size).await?;
        let actual_sha = hex::encode(Sha256::digest(&bytes));
        if actual_sha != bundle.sha256 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Cloud plugin {} checksum mismatch", bundle.id),
            ));
        }
        let stage = tempfile::Builder::new()
            .prefix(".cloud-hydrate-")
            .tempdir_in(root)?;
        unpack_plugin_tar_gz(&bytes, stage.path())?;
        fs::rename(stage.keep(), &target)?;
    }
    Ok(state.sources)
}

pub(crate) async fn persist(
    root: &Path,
    sources: &install::Sources,
    remote: &RemoteSync,
    broker: &StorageBroker,
) -> io::Result<()> {
    let previous = match remote
        .get_host_blob(HOST_PLUGINS_KEY)
        .await
        .map_err(io::Error::other)?
    {
        Some(raw) => serde_json::from_value::<CloudPluginsState>(raw).unwrap_or_default(),
        None => CloudPluginsState::default(),
    };
    let prev_by_id: BTreeMap<String, CloudPluginBundle> = previous
        .plugins
        .into_iter()
        .map(|bundle| (bundle.id.clone(), bundle))
        .collect();

    let mut next_bundles = Vec::new();
    let mut active_objects = BTreeSet::new();
    for (id, folder) in list_plugin_folders(root)? {
        let (archive, size, sha256) = pack_plugin_dir(&folder)?;
        let object_id = bundle_object_id(&id, &sha256);
        active_objects.insert(object_id.clone());
        let unchanged = prev_by_id
            .get(&id)
            .is_some_and(|old| old.object_id == object_id && old.sha256 == sha256);
        if !unchanged {
            broker
                .upload_blob(
                    &object_id,
                    archive.path(),
                    size,
                    "application/gzip",
                    &sha256,
                )
                .await?;
        }
        next_bundles.push(CloudPluginBundle {
            id,
            object_id,
            sha256,
            size,
        });
    }

    let next_state = CloudPluginsState {
        plugins: next_bundles,
        sources: sources.clone(),
    };
    let payload = serde_json::to_value(&next_state).map_err(io::Error::other)?;
    remote
        .set_host_blob(HOST_PLUGINS_KEY, payload)
        .await
        .map_err(io::Error::other)?;

    let obsolete: Vec<String> = prev_by_id
        .into_values()
        .map(|old| old.object_id)
        .filter(|id| !active_objects.contains(id))
        .collect();
    if !obsolete.is_empty()
        && let Err(error) = broker.delete_files(&obsolete).await
    {
        eprintln!("Could not clean up obsolete cloud plugin bundles: {error}");
    }
    Ok(())
}

fn valid_plugin_folder_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn bundle_object_id(id: &str, sha256: &str) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    format!("plugin_{safe}_{}", &sha256[..16.min(sha256.len())])
}

fn list_plugin_folders(root: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut dirs = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_plugin_folder_name(&name) {
            continue;
        }
        let path = entry.path();
        if fs::symlink_metadata(&path)?.is_dir() {
            dirs.push((name, path));
        }
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(dirs)
}

fn collect_regular_files(root: &Path, current: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    let mut entries: Vec<_> = fs::read_dir(current)?.collect::<io::Result<_>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_regular_files(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path.strip_prefix(root).map_err(io::Error::other)?;
            out.push(rel.to_owned());
        }
    }
    Ok(())
}

fn pack_plugin_dir(dir: &Path) -> io::Result<(tempfile::NamedTempFile, u64, String)> {
    let mut files = Vec::new();
    collect_regular_files(dir, dir, &mut files)?;
    files.sort();

    let temp = tempfile::NamedTempFile::new()?;
    {
        let encoder = GzEncoder::new(temp.reopen()?, Compression::default());
        let mut tar = tar::Builder::new(encoder);
        for rel in files {
            let full = dir.join(&rel);
            let data = fs::read(&full)?;
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_mtime(0);
            header.set_uid(0);
            header.set_gid(0);
            header.set_cksum();
            tar.append_data(&mut header, &rel, data.as_slice())?;
        }
        let encoder = tar.into_inner()?;
        encoder.finish()?;
    }

    let mut file = File::open(temp.path())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((temp, total, hex::encode(hasher.finalize())))
}

fn unpack_plugin_tar_gz(bytes: &[u8], dest: &Path) -> io::Result<()> {
    let decoder = GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(decoder);
    for entry in archive.entries()? {
        let mut entry = entry?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let rel = entry.path()?.into_owned();
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsafe path inside cloud plugin archive",
            ));
        }
        let target = dest.join(&rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut out = File::create(&target)?;
        io::copy(&mut entry, &mut out)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_and_unpack_is_deterministic_and_roundtrips() {
        let src = tempfile::tempdir().unwrap();
        fs::create_dir_all(src.path().join("dist")).unwrap();
        fs::write(src.path().join("plugin.json"), r#"{"id":"hello"}"#).unwrap();
        fs::write(src.path().join("dist/ui.js"), "export default 42;").unwrap();

        let (archive1, size1, sha1) = pack_plugin_dir(src.path()).unwrap();
        let (_archive2, size2, sha2) = pack_plugin_dir(src.path()).unwrap();
        assert_eq!(size1, size2);
        assert_eq!(sha1, sha2);

        let dst = tempfile::tempdir().unwrap();
        let bytes = fs::read(archive1.path()).unwrap();
        unpack_plugin_tar_gz(&bytes, dst.path()).unwrap();
        assert_eq!(
            fs::read_to_string(dst.path().join("dist/ui.js")).unwrap(),
            "export default 42;"
        );
    }
}
