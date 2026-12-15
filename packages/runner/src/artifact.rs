#![cfg(any(windows, target_os = "macos", target_os = "linux"))]

use reqwest::{Client, Url, header};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::{NamedTempFile, TempPath};
use tokamaq_worker::WORKER_FRAME_BYTES;

#[derive(Clone)]
pub(crate) struct RemotePluginSource {
    pub(crate) base_url: Url,
    pub(crate) auth: header::HeaderValue,
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn cache_dir(cache_root: &Path, request: &crate::local::Artifact) -> Option<PathBuf> {
    if request.id.is_empty()
        || matches!(request.id.as_str(), "." | "..")
        || request.id.len() > 128
        || !request
            .id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        || !is_sha256_hex(&request.entry_hash)
        || !is_sha256_hex(&request.code_hash)
    {
        return None;
    }
    Some(
        cache_root
            .join(&request.id)
            .join(format!("{}-{}", request.entry_hash, request.code_hash)),
    )
}

pub(super) fn quickjs_bundle_checked(
    root: &Path,
    cache_root: &Path,
    request: &crate::local::Artifact,
) -> Result<TempPath, ArtifactError> {
    match quickjs_bundle_inner(root, request) {
        Ok(code) => Ok(code),
        Err(ArtifactError::Missing(plugin)) => {
            if let Some(dir) = cache_dir(cache_root, request)
                && dir.is_dir()
                && let Ok(code) = quickjs_bundle_inner(&dir, request)
            {
                return Ok(code);
            }
            Err(ArtifactError::Missing(plugin))
        }
        Err(error) => Err(error),
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
pub(super) fn quickjs_bundle(
    root: &Path,
    request: &crate::local::Artifact,
) -> Result<TempPath, String> {
    quickjs_bundle_inner(root, request).map_err(|error| error.to_string())
}

fn quickjs_bundle_inner(
    root: &Path,
    request: &crate::local::Artifact,
) -> Result<TempPath, ArtifactError> {
    let (folder, manifest) =
        artifact_folder(root, &request.id, &request.entry_hash, &request.code_hash)?;
    for contract in ["contracts", "contractProviders"]
        .into_iter()
        .flat_map(|field| manifest[field].as_array().into_iter().flatten())
    {
        if contract["on"] == "caller" && contract["dataMethods"] != true {
            let name = contract["name"].as_str().unwrap_or("<unnamed>");
            let owner = contract["owner"].as_str().unwrap_or(&request.id);
            return Err(ArtifactError::Invalid(format!(
                "Local contract {owner}/{name} is not all plain data; QuickJS requires dataMethods: true. Rebuild or update this plugin."
            )));
        }
    }
    // Verify both assets as part of the build identity, even though QuickJS
    // only evaluates the local bundle.
    let _entry =
        snapshot(&folder, "local-entry.js", &request.entry_hash).map_err(ArtifactError::Invalid)?;
    snapshot(&folder, "local.js", &request.code_hash).map_err(ArtifactError::Invalid)
}

pub(super) async fn fetch_runner_file(
    client: &Client,
    source: &RemotePluginSource,
    plugin_id: &str,
    file: &'static str,
) -> Result<Vec<u8>, String> {
    let url = source
        .base_url
        .join(&format!("plugins/{plugin_id}/runner/{file}"))
        .map_err(|error| format!("Invalid plugin asset URL: {error}"))?;
    let response = client
        .get(url)
        .header(header::AUTHORIZATION, source.auth.clone())
        .send()
        .await
        .map_err(|error| format!("Could not download {plugin_id}/{file}: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Could not download {plugin_id}/{file} (HTTP {})",
            response.status().as_u16()
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Could not read {plugin_id}/{file}: {error}"))?;
    Ok(bytes.to_vec())
}

fn verify_downloaded_bundle(
    request: &crate::local::Artifact,
    manifest_bytes: &[u8],
    entry_bytes: &[u8],
    code_bytes: &[u8],
) -> Result<(), String> {
    let manifest: Value = serde_json::from_slice(manifest_bytes)
        .map_err(|error| format!("Invalid downloaded plugin manifest: {error}"))?;
    if manifest["plugin"]["id"] != request.id
        || manifest["entries"]["local"]["entry"] != "local-entry.js"
        || manifest["entries"]["local"]["code"] != "local.js"
        || manifest["hashes"]["local-entry.js"] != request.entry_hash
        || manifest["hashes"]["local.js"] != request.code_hash
    {
        return Err(format!(
            "Downloaded plugin manifest for {} does not match expected build hashes",
            request.id
        ));
    }
    if format!("{:x}", Sha256::digest(entry_bytes)) != request.entry_hash {
        return Err(format!(
            "Downloaded local-entry.js for {} failed SHA-256 verification",
            request.id
        ));
    }
    if format!("{:x}", Sha256::digest(code_bytes)) != request.code_hash {
        return Err(format!(
            "Downloaded local.js for {} failed SHA-256 verification",
            request.id
        ));
    }
    Ok(())
}

fn write_cached_bundle(
    parent: &Path,
    target: PathBuf,
    manifest_bytes: &[u8],
    entry_bytes: &[u8],
    code_bytes: &[u8],
) -> Result<PathBuf, String> {
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let stage = tempfile::Builder::new()
        .prefix(".fetch-")
        .tempdir_in(parent)
        .map_err(|error| error.to_string())?;
    fs::write(stage.path().join("manifest.json"), manifest_bytes)
        .map_err(|error| error.to_string())?;
    fs::write(stage.path().join("local-entry.js"), entry_bytes)
        .map_err(|error| error.to_string())?;
    fs::write(stage.path().join("local.js"), code_bytes).map_err(|error| error.to_string())?;
    let staged_path = stage.keep();
    match fs::rename(&staged_path, &target) {
        Ok(()) => Ok(target),
        Err(_) if target.is_dir() => {
            let _ = fs::remove_dir_all(&staged_path);
            Ok(target)
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&staged_path);
            Err(error.to_string())
        }
    }
}

pub(super) async fn fetch_and_cache(
    source: &RemotePluginSource,
    cache_root: &Path,
    request: &crate::local::Artifact,
) -> Result<PathBuf, String> {
    let target =
        cache_dir(cache_root, request).ok_or_else(|| "Invalid local plugin identity".to_owned())?;
    if target.is_dir() {
        return Ok(target);
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| format!("Could not initialize plugin cache client: {error}"))?;

    let (manifest_bytes, entry_bytes, code_bytes) = tokio::try_join!(
        fetch_runner_file(&client, source, &request.id, "manifest.json"),
        fetch_runner_file(&client, source, &request.id, "local-entry.js"),
        fetch_runner_file(&client, source, &request.id, "local.js"),
    )?;
    verify_downloaded_bundle(request, &manifest_bytes, &entry_bytes, &code_bytes)?;
    let parent = target
        .parent()
        .ok_or_else(|| "Invalid plugin cache path".to_owned())?
        .to_owned();
    tokio::task::spawn_blocking(move || {
        write_cached_bundle(&parent, target, &manifest_bytes, &entry_bytes, &code_bytes)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug)]
pub(super) enum ArtifactError {
    Missing(String),
    Invalid(String),
}

impl std::fmt::Display for ArtifactError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(plugin) => write!(
                f,
                "Install the matching build of {plugin} on this machine to run its caller actions"
            ),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}

pub(super) fn artifact_folder(
    root: &Path,
    plugin: &str,
    entry_hash: &str,
    code_hash: &str,
) -> Result<(std::path::PathBuf, Value), ArtifactError> {
    if plugin.is_empty()
        || matches!(plugin, "." | "..")
        || plugin.len() > 128
        || !plugin
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
    {
        return Err(ArtifactError::Invalid(
            "Invalid local plugin identity".into(),
        ));
    }
    let matches = |path: &Path| {
        let manifest = File::open(path.join("manifest.json")).ok()?;
        let json: Value = serde_json::from_reader(manifest.take(WORKER_FRAME_BYTES as u64)).ok()?;
        (json["plugin"]["id"] == plugin
            && json["entries"]["local"]["entry"] == "local-entry.js"
            && json["entries"]["local"]["code"] == "local.js"
            && json["hashes"]["local-entry.js"] == entry_hash
            && json["hashes"]["local.js"] == code_hash)
            .then(|| (path.to_owned(), json))
    };
    // Prefer the usual id-named path, but dev installs may use other folder names.
    let (folder, manifest) = [root.to_owned(), root.join(plugin)]
        .into_iter()
        .flat_map(|dir| [dir.join("dist"), dir])
        .find_map(|dir| matches(&dir))
        .or_else(|| {
            std::fs::read_dir(root)
                .ok()?
                .filter_map(Result::ok)
                .find_map(|item| {
                    let dir = item.path();
                    matches(&dir).or_else(|| matches(&dir.join("dist")))
                })
        })
        .ok_or_else(|| ArtifactError::Missing(plugin.into()))?;
    let folder = folder
        .canonicalize()
        .map_err(|error| ArtifactError::Invalid(error.to_string()))?;
    if !folder.starts_with(root) {
        return Err(ArtifactError::Invalid(
            "Local plugin path escapes its install directory".into(),
        ));
    }
    Ok((folder, manifest))
}

pub(super) fn snapshot(folder: &Path, file: &str, hash: &str) -> Result<TempPath, String> {
    let path = folder
        .join(file)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !path.starts_with(folder) {
        return Err("Local plugin asset escapes its install directory".into());
    }
    let mut source = File::open(path).map_err(|error| error.to_string())?;
    if !source
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("Local plugin asset must be a regular file".into());
    }
    // Run the verified bytes, even if the installed build is replaced between
    // this check and the plugin process opening the file.
    let mut copy: NamedTempFile = tempfile::Builder::new()
        .suffix(".mjs")
        .tempfile()
        .map_err(|error| error.to_string())?;
    let mut actual = Sha256::new();
    let mut bytes = [0; 16 * 1024];
    loop {
        let size = source.read(&mut bytes).map_err(|error| error.to_string())?;
        if size == 0 {
            break;
        }
        actual.update(&bytes[..size]);
        copy.write_all(&bytes[..size])
            .map_err(|error| error.to_string())?;
    }
    if format!("{:x}", actual.finalize()) != hash {
        return Err(format!("Local plugin asset hash mismatch: {file}"));
    }
    Ok(copy.into_temp_path())
}

pub(super) fn client_env(mut read: impl FnMut(&str) -> Option<String>) -> BTreeMap<String, String> {
    // Programs need OS paths and selected client configuration. Do not pass
    // provider keys or arbitrary overrides inherited by the Runner.
    [
        "HOME",
        // Both CLI profiles can live outside HOME.
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "USER",
        "LANG",
        "SHELL",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "COMSPEC",
        "PATHEXT",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_DATA_HOME",
        "TEMP",
        "TMP",
        "USERNAME",
        "HOMEDRIVE",
        "HOMEPATH",
    ]
    .into_iter()
    .filter_map(|name| read(name).map(|value| (name.to_owned(), value)))
    .collect()
}

#[cfg(all(test, any(windows, target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, path::PathBuf};

    fn bundle(root: &Path) -> Result<TempPath, String> {
        quickjs_bundle(
            root,
            &crate::local::Artifact {
                id: "example".into(),
                entry_hash: ENTRY_HASH.into(),
                code_hash: CODE_HASH.into(),
            },
        )
    }

    const ENTRY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const CODE_HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn install(root: &Path) -> PathBuf {
        let folder = root.join("example").join("dist");
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join("manifest.json"),
            json!({
                "plugin": { "id": "example" },
                "entries": { "local": { "entry": "local-entry.js", "code": "local.js" } },
                "hashes": { "local-entry.js": ENTRY_HASH, "local.js": CODE_HASH },
            })
            .to_string(),
        )
        .unwrap();
        fs::write(folder.join("local-entry.js"), "").unwrap();
        fs::write(folder.join("local.js"), "abc").unwrap();
        folder
    }

    #[test]
    fn snapshots_an_installed_artifact_before_it_is_replaced() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let folder = install(&root);
        let code = bundle(&root).unwrap();
        fs::write(folder.join("local.js"), "replacement").unwrap();
        assert_eq!(fs::read_to_string(&code).unwrap(), "abc");
    }

    #[test]
    fn rejects_artifact_bytes_that_do_not_match_the_manifest() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let folder = install(&root);
        fs::write(folder.join("local.js"), "tampered").unwrap();
        assert_eq!(
            bundle(&root).unwrap_err(),
            "Local plugin asset hash mismatch: local.js"
        );
    }

    #[test]
    fn requires_a_matching_local_install() {
        let root = tempfile::tempdir().unwrap();
        let error = bundle(root.path()).unwrap_err();
        assert!(error.contains("Install the matching build of example"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_an_installed_folder_outside_the_plugin_root() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        install(outside.path());
        std::os::unix::fs::symlink(outside.path().join("example"), root.path().join("example"))
            .unwrap();
        assert_eq!(
            bundle(root.path()).unwrap_err(),
            "Local plugin path escapes its install directory"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_an_asset_outside_its_installed_folder() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let folder = install(&root);
        let outside = root.join("outside.js");
        fs::write(&outside, "abc").unwrap();
        fs::remove_file(folder.join("local.js")).unwrap();
        std::os::unix::fs::symlink(&outside, folder.join("local.js")).unwrap();
        assert_eq!(
            bundle(&root).unwrap_err(),
            "Local plugin asset escapes its install directory"
        );
    }

    #[test]
    fn client_environment_keeps_os_paths_and_drops_application_secrets() {
        let inherited = BTreeMap::from([
            ("HOME", "/home/user"),
            ("CLAUDE_CONFIG_DIR", "/home/user/custom-claude"),
            ("CODEX_HOME", "/home/user/custom-codex"),
            ("SSH_AUTH_SOCK", "/tmp/example-ssh-agent.sock"),
            ("SSH_AGENT_PID", "1000"),
            ("HTTPS_PROXY", "https://proxy.example"),
            ("HTTP_PROXY", "http://proxy.example"),
            ("NO_PROXY", "localhost"),
            ("NODE_EXTRA_CA_CERTS", "/home/user/ca.pem"),
            ("SYSTEMROOT", "C:/Windows"),
            ("XDG_DATA_HOME", "/home/user/.data"),
            ("TOKAMAQ_PLUGIN_DIR", "/private/plugins"),
            ("ANTHROPIC_API_KEY", "credential"),
            ("ANTHROPIC_AUTH_TOKEN", "credential"),
            ("ANTHROPIC_BASE_URL", "https://gateway.example"),
            ("NODE_OPTIONS", "--require /tmp/injected.js"),
            ("PATH", "/untrusted/path"),
        ]);
        let env = client_env(|name| inherited.get(name).map(ToString::to_string));
        assert_eq!(
            env,
            BTreeMap::from([
                ("HOME".into(), "/home/user".into()),
                (
                    "CLAUDE_CONFIG_DIR".into(),
                    "/home/user/custom-claude".into()
                ),
                ("CODEX_HOME".into(), "/home/user/custom-codex".into()),
                ("SSH_AUTH_SOCK".into(), "/tmp/example-ssh-agent.sock".into()),
                ("SSH_AGENT_PID".into(), "1000".into()),
                ("HTTPS_PROXY".into(), "https://proxy.example".into()),
                ("HTTP_PROXY".into(), "http://proxy.example".into()),
                ("NO_PROXY".into(), "localhost".into()),
                ("NODE_EXTRA_CA_CERTS".into(), "/home/user/ca.pem".into()),
                ("SYSTEMROOT".into(), "C:/Windows".into()),
                ("XDG_DATA_HOME".into(), "/home/user/.data".into()),
            ]),
        );
    }
}
