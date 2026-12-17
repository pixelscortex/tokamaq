// The standalone Runner host shares the server's nested SurrealDB startup futures.
#![recursion_limit = "256"]

mod artifact;
mod desktop;
mod local;
mod ownership;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
mod remote;

use engine::PoolConfig;
use server::{Backend, data::Storage, websocket};
use std::{
    ffi::OsString,
    io::Read,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

enum Mode {
    Embedded(Config),
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    Connected(remote::Config),
}

struct Config {
    data: PathBuf,
    plugins: PathBuf,
    listen: SocketAddr,
    desktop: bool,
    token_file: Option<PathBuf>,
}

impl Config {
    fn read() -> anyhow::Result<Option<Mode>> {
        let mut args = std::env::args_os().skip(1);
        let mut data = None;
        let mut plugins = None;
        let mut listen = None;
        let mut token_file = None;
        let mut desktop = false;
        let mut server = None;
        let mut key_file = None;
        while let Some(flag) = args.next() {
            let value = |args: &mut dyn Iterator<Item = OsString>| {
                args.next()
                    .ok_or_else(|| anyhow::anyhow!("Missing value for {}", flag.to_string_lossy()))
            };
            match flag.to_str() {
                Some("--help") => {
                    println!(
                        "tokamaq-runner --plugins <directory> --data <path> --token-file <private file> [--listen <127.0.0.1:3000>]\ntokamaq-runner --server <address> --key-file <private file> --plugins <directory> --data <directory>"
                    );
                    return Ok(None);
                }
                Some("--server") => server = Some(value(&mut args)?),
                Some("--key-file") => key_file = Some(PathBuf::from(value(&mut args)?)),
                Some("--desktop") => desktop = true,
                Some("--plugins") => plugins = Some(PathBuf::from(value(&mut args)?)),
                Some("--data") => data = Some(PathBuf::from(value(&mut args)?)),
                Some("--listen") => {
                    listen = Some(value(&mut args)?.to_string_lossy().parse::<SocketAddr>()?)
                }
                Some("--token-file") => token_file = Some(PathBuf::from(value(&mut args)?)),
                _ => anyhow::bail!("Unknown option {}", flag.to_string_lossy()),
            }
        }
        if server.is_some() || key_file.is_some() {
            anyhow::ensure!(
                !desktop && token_file.is_none() && listen.is_none(),
                "--server cannot be combined with embedded Runner options"
            );
            #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
            anyhow::bail!("Connected Runner is unsupported on this platform");
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            return Ok(Some(Mode::Connected(remote::Config::new(
                server
                    .and_then(|value| value.into_string().ok())
                    .ok_or_else(|| anyhow::anyhow!("Missing or invalid --server"))?,
                key_file.ok_or_else(|| anyhow::anyhow!("Missing --key-file"))?,
                plugins.ok_or_else(|| anyhow::anyhow!("Missing --plugins"))?,
                data.ok_or_else(|| anyhow::anyhow!("Missing --data"))?,
            )?)));
        }
        anyhow::ensure!(
            desktop == token_file.is_none(),
            "Standalone Runner requires --token-file; desktop uses its private pipe"
        );
        anyhow::ensure!(
            !desktop || listen.is_none(),
            "The desktop Runner picks its own loopback port"
        );
        let listen = listen.unwrap_or_else(|| {
            SocketAddr::from((
                Ipv4Addr::LOCALHOST,
                if desktop {
                    0
                } else {
                    3000
                },
            ))
        });
        anyhow::ensure!(listen.ip().is_loopback(), "Runner must bind to loopback");
        Ok(Some(Mode::Embedded(Self {
            data: data.ok_or_else(|| anyhow::anyhow!("Missing --data"))?,
            plugins: plugins.ok_or_else(|| anyhow::anyhow!("Missing --plugins"))?,
            desktop,
            token_file,
            listen,
        })))
    }

    fn prepare_storage(&self) -> anyhow::Result<(PathBuf, PathBuf)> {
        let app_data = self
            .data
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
            .canonicalize()?;
        let data = app_data.join(
            self.data
                .file_name()
                .ok_or_else(|| anyhow::anyhow!("Expected a store folder"))?,
        );
        if self.desktop {
            ownership::private_directory(&app_data)?;
        }
        ownership::private_directory(&data)?;
        Ok((app_data, data.canonicalize()?))
    }
}

fn access(
    config: &Config,
    commands: watch::Sender<tokamaq_worker::runner::RemoteCommand>,
    stop: CancellationToken,
) -> anyhow::Result<String> {
    let token = if config.desktop {
        // No workspace or plugin code starts until the supervisor has set up
        // the guardian/job and written the secret.
        desktop::access(commands, stop)?
    } else {
        let path = config
            .token_file
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Missing token file"))?;
        read_secret(path)?
    };
    anyhow::ensure!(valid_secret(&token), "Expected a 64-digit hex secret");
    Ok(token)
}

fn read_secret(path: &Path) -> anyhow::Result<String> {
    let metadata = std::fs::symlink_metadata(path)?;
    anyhow::ensure!(metadata.is_file(), "Token must be a regular file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        anyhow::ensure!(
            metadata.permissions().mode() & 0o077 == 0,
            "Token file must be private (chmod 600)"
        );
    }
    let mut token = String::new();
    std::fs::File::open(path)?
        .take(67)
        .read_to_string(&mut token)?;
    let token = token.trim_end_matches(['\r', '\n']);
    anyhow::ensure!(valid_secret(token), "Expected a 64-digit hex secret");
    Ok(token.to_owned())
}

fn valid_secret(token: &str) -> bool {
    if token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return true;
    }
    if token.len() > 4096 {
        return false;
    }
    let mut parts = token.split('.');
    let valid_part = |part: Option<&str>| {
        part.is_some_and(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
    };
    valid_part(parts.next())
        && valid_part(parts.next())
        && valid_part(parts.next())
        && parts.next().is_none()
}

async fn signals(stop: CancellationToken) -> std::io::Result<()> {
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::spawn(async move {
        #[cfg(unix)]
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        stop.cancel();
    });
    Ok(())
}

async fn check_plugin_host() -> anyhow::Result<()> {
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    {
        tokamaq_worker::require_local_host(&std::env::current_exe()?)
            .await
            .map_err(anyhow::Error::msg)?;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let _telemetry = tokamaq_telemetry::init("tokamaq-runner");
    let Some(mode) = Config::read()? else {
        return Ok(());
    };
    let stop = CancellationToken::new();
    match mode {
        Mode::Embedded(config) => run_embedded(config, stop).await,
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        Mode::Connected(config) => remote::run(config, stop).await,
    }
}

async fn run_embedded(config: Config, stop: CancellationToken) -> anyhow::Result<()> {
    tokamaq_telemetry::set_dir(config.data.join("telemetry"));
    let (send, commands) = watch::channel(tokamaq_worker::runner::RemoteCommand::default());
    let token = access(&config, send, stop.clone())?;
    check_plugin_host().await?;
    signals(stop.clone()).await?;
    let listener = tokio::net::TcpListener::bind(config.listen).await?;
    let ws = format!("ws://{}/ws", listener.local_addr()?);
    let plugins = config.plugins.canonicalize()?;
    let (app_data, data) = config.prepare_storage()?;
    let directory = if config.desktop {
        &app_data
    } else {
        &data
    };
    let legacy = (config.desktop || config.data.file_name().is_some_and(|name| name == "store"))
        .then_some(app_data.as_path());
    let claim = ownership::Owner::claim(data.clone(), directory, legacy, config.desktop, &stop);
    let owner = match claim.await? {
        ownership::Claim::Owned(owner) => owner,
        ownership::Claim::Stopped => return Ok(()),
        ownership::Claim::Busy(holder) => return store_in_use(config.desktop, holder),
    };
    if stop.is_cancelled() {
        return Ok(());
    }

    let local = local::Local::new(plugins.clone(), app_data);
    // The desktop must be able to repair a bad offline install from Settings.
    // Skip the failed plugin and required dependents, without accepting new grants.
    let storage = Storage::Disk(config.data);
    let backend = if config.desktop {
        Backend::start_shared_plugins(storage, PoolConfig::default(), &plugins).await
    } else {
        Backend::start_plugins(storage, PoolConfig::default(), &plugins).await
    };
    let backend = match backend {
        Ok(backend) => backend,
        // A server started directly with --data may hold SurrealKV's lock
        // without participating in desktop store ownership.
        Err(error) if error.to_string().contains("is already locked by another") => {
            return store_in_use(config.desktop, None);
        }
        Err(error) => return Err(error.into()),
    };
    local.observe(backend.server(), &ws).await?;
    let control = match owner.publish(&ws) {
        Ok(control) => control,
        Err(error) => {
            backend.close().await?;
            return Err(error);
        }
    };
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    let remote = config
        .desktop
        .then(|| tokio::spawn(desktop::follow(local.clone(), commands, stop.clone())));
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    drop(commands);
    println!("Tokamaq listening on {ws}");
    let serving = websocket::serve_runner(
        listener,
        backend.server().clone(),
        stop.clone().cancelled_owned(),
        websocket::LocalAccess {
            token,
            identity: serde_json::json!({ "url": ws, "pid": std::process::id() }),
        },
        control,
        local.route(),
        config.desktop,
    )
    .await;
    stop.cancel();
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    if let Some(remote) = remote {
        let _ = remote.await;
    }
    local.shutdown().await;
    let closed = backend.close().await;
    serving?;
    closed?;
    Ok(())
}

fn store_in_use(desktop: bool, holder: Option<(u32, &'static str)>) -> anyhow::Result<()> {
    let detail = holder.map_or_else(String::new, |(pid, program)| {
        format!(" by {program} (PID {pid})")
    });
    let message =
        format!("Store is in use{detail}. Close the process before starting this Runner again.");
    if desktop {
        println!("{}{message}", tokamaq_worker::runner::STORE_BUSY);
    }
    Err(anyhow::Error::msg(message))
}
