use std::path::{Path, PathBuf};
use tauri::Manager;
use tokamaq_worker::runner::{Endpoint, Folders, RemoteStatus, RemoteTarget, Runner};

/// The Runner, and the plugins folder it scans (for "Reveal in Finder").
pub struct Host(Result<(Runner, PathBuf), String>);

pub fn start(app: &tauri::AppHandle) {
    let runner = configuration().map(|(binary, folders)| {
        // The supervisor uses the Tauri runtime, not the window's lifetime.
        let runtime = tauri::async_runtime::handle();
        let _entered = runtime.inner().enter();
        let plugins = folders.plugins.clone();
        (
            Runner::start(binary, folders.data, folders.plugins),
            plugins,
        )
    });
    app.manage(Host(runner));
}

fn configuration() -> Result<(PathBuf, Folders), String> {
    let binary = binary()?;
    let folders = Folders::resolve(
        cfg!(debug_assertions),
        std::env::var_os("TOKAMAQ_SERVER_DIR").map(PathBuf::from),
        std::env::var_os("TOKAMAQ_PLUGIN_DIR").map(PathBuf::from),
        |name| {
            directories::ProjectDirs::from("com", "pixelscortex", name)
                .map(|paths| paths.data_local_dir().to_owned())
        },
    )?;
    Ok((binary, folders))
}

fn binary() -> Result<PathBuf, String> {
    let name = format!("tokamaq-runner{}", std::env::consts::EXE_SUFFIX);
    if cfg!(debug_assertions) {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        for profile in ["debug", "release"] {
            let path = root.join(profile).join(&name);
            if path.is_file() {
                return Ok(path);
            }
        }
    }
    let path = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .with_file_name(name);
    if !path.is_file() {
        return Err("Tokamaq Runner binary is missing; run the app preparation script".into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn tokamaq_endpoint(host: tauri::State<'_, Host>) -> Result<Endpoint, String> {
    host.0.as_ref().map_err(Clone::clone)?.0.endpoint().await
}

#[tauri::command]
pub fn tokamaq_set_remote_runner(
    host: tauri::State<'_, Host>,
    remote: Option<RemoteTarget>,
) -> Result<Option<u32>, String> {
    if !cfg!(any(windows, target_os = "macos", target_os = "linux")) {
        return Ok(None);
    }
    let (runner, _) = host.0.as_ref().map_err(Clone::clone)?;
    if let Some(target) = &remote {
        validate_remote(target)?;
    }
    Ok(Some(runner.set_remote(remote)))
}

fn validate_remote(target: &RemoteTarget) -> Result<(), String> {
    // Joined servers live in webview storage. Native can validate the destination,
    // but cannot independently attest that the shell joined it.
    let invalid = || "Expected an HTTPS origin or a loopback HTTP origin".to_owned();
    if target.origin.len() > 2048
        || target.origin.chars().any(char::is_whitespace)
        || target.origin.chars().any(char::is_control)
        || target.origin.contains(['\\', '@', '?', '#'])
        || target.origin.contains("/..")
        || target.origin.contains("/./")
    {
        return Err(invalid());
    }
    let url = tauri::Url::parse(&target.origin).map_err(|_| invalid())?;
    let Some(host) = url.host_str() else {
        return Err(invalid());
    };
    if !valid_remote_path(url.path()) {
        return Err(invalid());
    }
    let is_loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || url.scheme() == "http" && is_loopback) {
        return Err(invalid());
    }
    if !valid_remote_key(&target.key) {
        return Err("Invalid device key".into());
    }
    Ok(())
}

fn valid_remote_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return true;
    }
    let Some(id) = trimmed.strip_prefix("/w/") else {
        return false;
    };
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_remote_key(key: &str) -> bool {
    if key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return true;
    }
    if key.len() > 4096 {
        return false;
    }
    let mut parts = key.split('.');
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

#[tauri::command]
pub async fn tokamaq_wait_remote_runner(
    host: tauri::State<'_, Host>,
    revision: u32,
) -> Result<RemoteStatus, String> {
    Ok(host
        .0
        .as_ref()
        .map_err(Clone::clone)?
        .0
        .wait_remote(revision)
        .await)
}

/// Opens the Runner's plugins folder in the system file manager (Settings → Plugins).
/// It takes no path: the window can reveal this one folder and nothing else.
#[tauri::command]
pub async fn reveal_plugins_folder(host: tauri::State<'_, Host>) -> Result<(), String> {
    let folder = host.0.as_ref().map_err(Clone::clone)?.1.clone();
    tauri::async_runtime::spawn_blocking(move || reveal(&folder))
        .await
        .map_err(|_| "Could not open the plugins folder".to_owned())?
}

fn reveal(folder: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(target_os = "linux")]
    let program = "xdg-open";
    #[cfg(target_os = "windows")]
    let program = "explorer.exe";

    let status = std::process::Command::new(program)
        .arg(folder)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| "Could not open the plugins folder".to_owned())?;
    // Explorer can delegate to an existing process and exit with code 1.
    if status.success() || (cfg!(target_os = "windows") && status.code() == Some(1)) {
        Ok(())
    } else {
        Err("Could not open the plugins folder".to_owned())
    }
}

pub async fn shutdown(app: &tauri::AppHandle) {
    if let Ok((runner, _)) = &app.state::<Host>().0 {
        runner.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_targets_must_be_plain_secure_or_loopback_origins() {
        let mut target = RemoteTarget {
            origin: String::new(),
            key: "a".repeat(64),
        };
        for origin in [
            "https://server.example",
            "https://ws-stage.tokamaq.app/w/fb988279afab",
            "http://127.0.0.1:43123",
            "http://[::1]:43123/",
        ] {
            target.origin = origin.to_owned();
            assert!(validate_remote(&target).is_ok(), "{origin}");
        }
        target.origin = "https://ws-stage.tokamaq.app/w/fb988279afab".into();
        target.key = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSJ9.sig_123-abc".into();
        assert!(validate_remote(&target).is_ok());
        target.key = "a".repeat(64);
        for origin in [
            "wss://server.example",
            "http://server.example",
            "https://person@server.example",
            "https://server.example/..",
            "https://server.example?foo",
            "https://server.example#part",
        ] {
            target.origin = origin.to_owned();
            assert!(validate_remote(&target).is_err(), "{origin}");
        }
    }
}
