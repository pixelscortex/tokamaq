//! Headless composition only: configuration and process signals live here, not
//! in storage/features. Local desktop mode uses an authenticated independent server.

mod scaffold;

use engine::{Bundle, PoolConfig};
use server::{Backend, BackendConfig, data::Storage, local_endpoint, storage, websocket};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

// Hash the executable rather than the plugin catalog: native host changes must
// invalidate reuse even when the JavaScript and package version are unchanged.
fn build_id() -> Result<String, Box<dyn std::error::Error>> {
    let mut executable = File::open(std::env::current_exe()?)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = executable.read(&mut buffer)?;
        if count == 0 {
            return Ok(format!("{:x}", hash.finalize()));
        }
        hash.update(&buffer[..count]);
    }
}

fn local_ownership(directory: &Path) -> Result<File, Box<dyn std::error::Error>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(directory.join("server-owner.lock"))?;
    file.try_lock()
        .map_err(|error| format!("Cannot acquire local server ownership: {error}"))?;
    Ok(file)
}

fn local_directory() -> Result<PathBuf, Box<dyn std::error::Error>> {
    application_directory("Tokamaq")
}

fn application_directory(name: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(std::env::var_os("TOKAMAQ_SERVER_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            directories::ProjectDirs::from("com", "pixelscortex", name)
                .map(|p| p.data_local_dir().to_owned())
        })
        .ok_or("Cannot locate application data directory")?)
}

fn capability(directory: &Path) -> Result<String, Box<dyn std::error::Error>> {
    Ok(local_endpoint::private_token(
        &directory.join(local_endpoint::LEGACY_TOKEN),
    )?)
}

async fn plugin_command(args: Vec<String>) -> Result<(), Box<dyn std::error::Error>> {
    let path = match args.as_slice() {
        [command, path] if command == "create" => return scaffold::create(Path::new(path)),
        [command] if command == "list" => "/plugins".to_owned(),
        [command, repo, rest @ ..] if command == "install" => {
            let (tag, ids) = match rest {
                [flag, tag, ids @ ..] if flag == "--tag" => (Some(tag), ids),
                [flag] if flag == "--tag" => {
                    return Err("Expected a release tag after --tag".into());
                }
                ids => (None, ids),
            };
            for id in ids {
                server::data::DataSpace::plugin(id)?;
            }
            let mut body = serde_json::json!({"repo": repo, "plugins": ids});
            if let Some(tag) = tag {
                body["tag"] = serde_json::json!(tag);
            }
            return print_plugin_results(local_request("/plugins/install", Some(body)).await?);
        }
        [command, ids @ ..] if command == "remove" && !ids.is_empty() => {
            for id in ids {
                server::data::DataSpace::plugin(id)?;
            }
            let body = serde_json::json!({"plugins": ids});
            return print_plugin_results(local_request("/plugins/remove", Some(body)).await?);
        }
        [command, id] if command == "reload" => {
            server::data::DataSpace::plugin(id)?;
            format!("/plugins/{id}/reload")
        }
        _ => {
            return Err(
                "Expected: tokamaq-server plugin create|list|reload|install|remove (see --help)"
                    .into(),
            );
        }
    };
    let body = if args[0] == "list" {
        None
    } else {
        Some(serde_json::json!({}))
    };
    println!("{}", local_request(&path, body).await?);
    Ok(())
}

fn print_plugin_results(result: serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
    let rows = result["results"]
        .as_array()
        .ok_or("Invalid plugin results")?;
    let mut failed = false;
    for row in rows {
        let id = row["id"].as_str().ok_or("Missing plugin ID")?;
        let status = row["status"].as_str().ok_or("Missing plugin status")?;
        failed |= status == "failed";
        let version = row["version"]
            .as_str()
            .map_or_else(String::new, |v| format!(" {v}"));
        let reason = row["reason"].as_str().map_or_else(String::new, |reason| {
            format!(": {}", reason.replace(['\n', '\r'], " "))
        });
        println!("{id}{version}: {status}{reason}");
    }
    if let Some(note) = result["note"].as_str() {
        eprintln!("{note}");
    }
    if failed {
        return Err("Plugin command failed".into());
    }
    Ok(())
}

async fn storage_command(
    args: Vec<String>,
    data: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let remove = match args.as_slice() {
        [command] if command == "uploads" => false,
        [command, flag] if command == "uploads" && flag == "--remove" => true,
        _ => {
            return Err(
                "Expected: tokamaq-server [--data <path>] storage uploads [--remove]".into(),
            );
        }
    };
    let result = if let Some(path) = data {
        storage::offline_uploads(path, remove).await?
    } else {
        let directory = local_directory()?;
        if directory
            .join(local_endpoint::RUNNER_DISCOVERY)
            .try_exists()?
            || directory
                .join(local_endpoint::LEGACY_DISCOVERY)
                .try_exists()?
        {
            let body = remove.then(|| serde_json::json!({}));
            local_request("/storage/control/uploads", body).await?
        } else {
            storage::offline_uploads(directory.join("store"), remove).await?
        }
    };
    if remove {
        println!(
            "Removed {} unfinished uploads",
            result["removed"].as_u64().ok_or("Invalid removal count")?
        );
    } else {
        for upload in serde_json::from_value::<Vec<storage::UploadStatus>>(result)? {
            println!(
                "{:?}\t{:?}\t{}\t{}\t{}\t{}\t{}",
                upload.plugin,
                upload.field,
                upload
                    .path
                    .as_ref()
                    .map_or_else(|| "-".into(), |path| format!("{path:?}")),
                upload.received,
                upload
                    .length
                    .map_or_else(|| "-".into(), |length| length.to_string()),
                upload.opened_at,
                upload.state,
            );
        }
    }
    Ok(())
}

async fn local_request(
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let directory = local_directory()?;
    let (discovery, credential) =
        match std::fs::read(directory.join(local_endpoint::RUNNER_DISCOVERY)) {
            Ok(bytes) => (bytes, local_endpoint::RUNNER_CONTROL),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (
                std::fs::read(directory.join(local_endpoint::LEGACY_DISCOVERY))?,
                local_endpoint::LEGACY_TOKEN,
            ),
            Err(error) => return Err(error.into()),
        };
    let identity: serde_json::Value = serde_json::from_slice(&discovery)?;
    let mut url =
        local_endpoint::http_url(identity["url"].as_str().ok_or("Invalid local discovery")?)?;
    url.set_path(path);
    let timeout = if path == "/plugins/install" {
        600
    } else {
        30
    };
    let client = local_endpoint::client(Duration::from_secs(timeout))?;
    let request = if let Some(body) = body {
        client
            .post(url)
            .header("content-type", "application/json")
            .body(body.to_string())
    } else {
        client.get(url)
    };
    let response = request
        .bearer_auth(local_endpoint::private_token(&directory.join(credential))?)
        .send()
        .await?;
    let status = response.status();
    let body = response.text().await?;
    if !status.is_success() {
        if matches!(path, "/plugins/install" | "/plugins/remove")
            && let Ok(value) = serde_json::from_str::<serde_json::Value>(&body)
            && value["results"].as_array().is_some_and(|rows| {
                !rows.is_empty()
                    && rows
                        .iter()
                        .all(|row| row["status"] == "failed" || row["status"] == "unchanged")
                    && rows.iter().any(|row| row["status"] == "failed")
            })
        {
            return Ok(value);
        }
        return Err(format!("Local command refused ({status}): {body}").into());
    }
    Ok(serde_json::from_str(&body)?)
}

struct Configuration {
    data: PathBuf,
    listen: SocketAddr,
    bundle: Option<PathBuf>,
    plugins: Option<PathBuf>,
    local: Option<PathBuf>,
    javascript: PoolConfig,
    web: Option<PathBuf>,
}

const USAGE: &str = "tokamaq-server (--plugins <directory> | --bundle <legacy feature.mjs>) [--local-dir <private directory>] [--local-path | --dev-local-path] [--build-id] [--data <path>] [--listen <127.0.0.1:3000>] [--web <directory>] [--workers <n>] [--queue <n>] [--heap-bytes <n>] [--call-ms <n>] [--load-ms <n>]\nMembers: tokamaq-server members | revoke <id> --server <https://address> [--token <owner key>] (or TOKAMAQ_TOKEN)\nControl: tokamaq-server plugin create <folder> | tokamaq-server plugin list | tokamaq-server plugin reload <id> | tokamaq-server plugin install <owner/repo> [--tag <tag>] [id...] | tokamaq-server plugin remove <id> [id...] (TOKAMAQ_SERVER_DIR selects local server)\nStorage: tokamaq-server [--data <path>] storage uploads [--remove]\nMigration: tokamaq-server stage-frozen-earth <workspace-id>";

async fn configuration() -> Result<Option<Configuration>, Box<dyn std::error::Error>> {
    let mut data = None;
    let mut listen = None;
    let mut web = std::env::var_os("TOKAMAQ_WEB_DIR").map(PathBuf::from);
    let mut bundle = None;
    let mut plugins = None;
    let mut local = None;
    let mut javascript = PoolConfig::default();
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        if matches!(flag.as_str(), "members" | "revoke") {
            server::identity::command(&flag, args.collect()).await?;
            return Ok(None);
        }
        if flag == "plugin" {
            plugin_command(args.collect()).await?;
            return Ok(None);
        }
        if flag == "storage" {
            storage_command(args.collect(), data).await?;
            return Ok(None);
        }
        if flag == "--build-id" {
            println!("{}", build_id()?);
            return Ok(None);
        }
        if flag == "--local-path" || flag == "--dev-local-path" {
            let path = if flag == "--dev-local-path" {
                application_directory("Tokamaq.dev")?
            } else {
                local_directory()?
            };
            println!("{}", path.display());
            return Ok(None);
        }
        if flag == "--help" {
            println!("{USAGE}");
            return Ok(None);
        }
        let value = args
            .next()
            .ok_or_else(|| format!("missing value for {flag}"))?;
        match flag.as_str() {
            "--data" => data = Some(value.into()),
            "--listen" => listen = Some(value.parse::<SocketAddr>()?),
            "--web" => web = Some(PathBuf::from(value)),
            "--bundle" => bundle = Some(PathBuf::from(value)),
            "--plugins" => plugins = Some(PathBuf::from(value)),
            "--local-dir" => {
                local = Some(PathBuf::from(value));
                // A local server picks a free loopback port unless a later --listen names one.
                listen = Some("127.0.0.1:0".parse()?);
            }
            "--workers" => javascript.workers = value.parse()?,
            "--queue" => javascript.queue_capacity = value.parse()?,
            "--heap-bytes" => javascript.limits.heap_bytes = value.parse()?,
            "--call-ms" => javascript.limits.call_timeout = Duration::from_millis(value.parse()?),
            "--load-ms" => javascript.limits.load_timeout = Duration::from_millis(value.parse()?),
            _ => return Err(format!("unknown option {flag}").into()),
        }
    }
    if local.is_some() && web.is_some() {
        return Err("--web cannot be combined with --local-dir".into());
    }
    let listen = if let Some(listen) = listen {
        listen
    } else if let Ok(port) = std::env::var("PORT") {
        SocketAddr::from(([0, 0, 0, 0], port.parse::<u16>()?))
    } else {
        "127.0.0.1:3000".parse()?
    };
    Ok(Some(Configuration {
        data: data.unwrap_or_else(|| PathBuf::from("tokamaq.db")),
        listen,
        bundle,
        plugins,
        local,
        javascript,
        web,
    }))
}

fn read_standalone_bundle(path: &Path) -> Result<Bundle, Box<dyn std::error::Error>> {
    let source = std::fs::read_to_string(path)?;
    let mut map_path = path.as_os_str().to_owned();
    map_path.push(".map");
    let map = std::fs::read_to_string(map_path).ok();
    let bundle = Bundle::new(source, map.as_deref())?;
    let transactions = path.with_file_name("transactions.js");
    let source = std::fs::read_to_string(&transactions).map_err(|error| {
        format!(
            "QuickJS actions require {}: {error}; rebuild the feature",
            transactions.display()
        )
    })?;
    let map = std::fs::read_to_string(path.with_file_name("transactions.js.map"))?;
    Ok(bundle.with_transactions(Bundle::new(source, Some(&map))?))
}

async fn start_backend(
    storage: Storage,
    javascript: PoolConfig,
    plugins: Option<PathBuf>,
    source: Option<Bundle>,
    hosted: bool,
) -> Result<(Backend, String), Box<dyn std::error::Error>> {
    let result = if let Some(root) = plugins {
        let backend = if hosted {
            Backend::start_shared_plugins(storage, javascript, &root).await?
        } else {
            Backend::start_plugins(storage, javascript, &root).await?
        };
        let hash = backend.server().plugins().await?["revision"]
            .as_str()
            .ok_or("Missing catalog revision")?
            .to_owned();
        (backend, hash)
    } else {
        let source = source.expect("validated legacy source");
        let hash = format!("{:x}", Sha256::digest(source.source().as_bytes()));
        let backend = Backend::start(BackendConfig {
            storage,
            bundle: Arc::new(source),
            javascript,
        })
        .await?;
        (backend, hash)
    };
    Ok(result)
}

async fn publish_identity(
    directory: Option<&Path>,
    identity: &serde_json::Value,
    backend: &Backend,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(directory) = directory {
        let temporary = directory.join(format!("server.json.{}.tmp", std::process::id()));
        let published = std::fs::write(&temporary, identity.to_string())
            .and_then(|_| std::fs::rename(&temporary, directory.join("server.json")));
        if let Err(error) = published {
            let _ = std::fs::remove_file(temporary);
            backend.close().await?;
            return Err(error.into());
        }
    }
    Ok(())
}

fn hosted_token(hosted: bool) -> Result<Option<String>, Box<dyn std::error::Error>> {
    if !hosted {
        return Ok(None);
    }
    let token = std::env::var("TOKAMAQ_ACCESS_TOKEN")
        .map_err(|_| "Hosted mode requires TOKAMAQ_ACCESS_TOKEN (at least 32 characters)")?;
    if token.chars().count() < 32 {
        return Err("TOKAMAQ_ACCESS_TOKEN must contain at least 32 characters".into());
    }
    Ok(Some(token))
}

fn log_listening(address: SocketAddr, authenticated: bool, hosted: bool) {
    println!(
        "Tokamaq listening on ws://{}/ws ({}, no TLS)",
        address,
        if authenticated {
            if hosted {
                "hosted access token"
            } else {
                "local capability"
            }
        } else {
            "unauthenticated local POC"
        }
    );
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _telemetry = tokamaq_telemetry::init("tokamaq-server");
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("stage-frozen-earth") {
        let workspace = args
            .next()
            .ok_or("stage-frozen-earth requires a workspace ID")?;
        if args.next().is_some() {
            return Err("Usage: tokamaq-server stage-frozen-earth <workspace-id>".into());
        }
        server::volume::stage_earth(workspace).await?;
        return Ok(());
    }
    run().await
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let Some(Configuration {
        mut data,
        listen,
        bundle,
        plugins,
        local,
        javascript,
        web,
    }) = configuration().await?
    else {
        return Ok(());
    };
    let hosted = web.is_some();
    let hosted_token = hosted_token(hosted)?;
    if !listen.ip().is_loopback() && !hosted {
        return Err("Non-loopback listeners require --web and TOKAMAQ_ACCESS_TOKEN".into());
    }
    let web = websocket::HostedWeb::configure(web, listen)?;
    if bundle.is_some() == plugins.is_some() {
        return Err("Specify exactly one of --plugins or --bundle".into());
    }
    let source = bundle.as_deref().map(read_standalone_bundle).transpose()?;
    let token = if let Some(directory) = &local {
        data = directory.join("store");
        Some(capability(directory)?)
    } else {
        hosted_token
    };
    // Keep ownership until AFTER ready-file removal. The database lock alone
    // releases during close(): a replacement could otherwise publish readiness
    // in that gap and have this process remove the replacement's descriptor.
    let _local_owner = local.as_deref().map(local_ownership).transpose()?;
    // Bind first: an unavailable address must not open storage or JS workers.
    let listener = tokio::net::TcpListener::bind(listen).await?;
    // Install fallible signal setup before owning any live datastore.
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let volume = server::volume::Volume::prepare(&data, plugins.as_deref(), hosted).await?;
    let storage = match server::data::RemoteConfig::from_env()? {
        Some(remote) => Storage::Remote(remote),
        None if volume.is_some() => Storage::Journaled(data.clone()),
        None => Storage::Disk(data.clone()),
    };
    tokamaq_telemetry::set_dir(data.join("telemetry"));
    let plugin_root = plugins.as_ref().map(std::fs::canonicalize).transpose()?;
    let build_id = build_id()?;
    let (backend, bundle_hash) =
        start_backend(storage, javascript, plugins, source, hosted).await?;
    let identities = resolve_identities(backend.server(), &data, token.as_deref(), hosted).await?;
    let backup = start_backup(volume, &backend).await?;
    let identity = serde_json::json!({
        "url": format!("ws://{}/ws", listener.local_addr()?),
        "pid": std::process::id(),
        "bundleHash": bundle_hash,
        "buildId": build_id,
        "pluginRoot": plugin_root,
    });
    publish_identity(local.as_deref(), &identity, &backend).await?;
    log_listening(listener.local_addr()?, token.is_some(), hosted);
    let serving = websocket::serve_with_identities(
        listener,
        backend.server().clone(),
        async move {
            // SIGTERM is used by process managers; Ctrl-C is the interactive path.
            #[cfg(unix)]
            {
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            }
            #[cfg(not(unix))]
            {
                let _ = tokio::signal::ctrl_c().await;
            }
        },
        token.map(|token| websocket::LocalAccess { token, identity }),
        web,
        identities,
    )
    .await;
    close_backend(backend, backup, serving, local).await
}

async fn start_backup(
    volume: Option<server::volume::Volume>,
    backend: &Backend,
) -> Result<Option<server::volume::Worker>, Box<dyn std::error::Error>> {
    if let Some(volume) = volume {
        let reader = backend
            .server()
            .backup_reader
            .clone()
            .ok_or("missing backup journal")?;
        match volume.start(reader).await {
            Ok(worker) => Ok(Some(worker)),
            Err(error) => {
                backend.close().await?;
                Err(error.into())
            }
        }
    } else {
        Ok(None)
    }
}

async fn close_backend(
    backend: Backend,
    backup: Option<server::volume::Worker>,
    serving: std::io::Result<()>,
    local: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let volume = match backup {
        Some(worker) => Some(worker.stop().await),
        None => None,
    };
    let closed = backend.close().await;
    if closed.is_ok()
        && let Some(volume) = volume
    {
        volume?.finish().await?;
    }
    finish_shutdown(serving, closed, local)
}

fn finish_shutdown(
    serving: std::io::Result<()>,
    closed: Result<(), server::Error>,
    local: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    if closed.is_ok()
        && let Some(directory) = local
    {
        // Readiness disappears only after the datastore shutdown barrier.
        let _ = std::fs::remove_file(directory.join("server.json"));
    }
    // Always await storage cleanup even when serving failed; retain both errors.
    match (serving, closed) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) => Err(error.into()),
        (Ok(()), Err(error)) => Err(error.into()),
        (Err(error), Err(close)) => Err(format!("{error}; shutdown failed: {close}").into()),
    }
}

async fn resolve_identities(
    server: &server::Server,
    data: &Path,
    token: Option<&str>,
    hosted: bool,
) -> Result<Arc<server::identity::Identities>, Box<dyn std::error::Error>> {
    if let Some(remote) = server.remote() {
        let owner_token = token.ok_or("Remote hosted mode requires TOKAMAQ_ACCESS_TOKEN")?;
        let owner_name = std::env::var("TOKAMAQ_OWNER_NAME").unwrap_or_else(|_| "Owner".into());
        return Ok(Arc::new(
            server::identity::Identities::hosted_remote(remote, owner_token, &owner_name).await?,
        ));
    }
    Ok(Arc::new(server::identity::Identities::configure(
        data, token, hosted,
    )?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_owner_covers_database_close_and_discovery_cleanup() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("dist/tests/local-owner-{}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        let owner = local_ownership(&path).unwrap();
        // Model the phase after the datastore lock has been released but the
        // old process has not yet removed its discovery file.
        assert!(local_ownership(&path).is_err());
        drop(owner);
        let replacement = local_ownership(&path).unwrap();
        drop(replacement);
        std::fs::remove_dir_all(path).unwrap();
    }
}
