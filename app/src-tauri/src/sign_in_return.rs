use std::process::{Command, Stdio};

#[tauri::command]
pub async fn sign_in_open_browser(url: String) -> Result<(), &'static str> {
    let parsed = tauri::Url::parse(&url).map_err(|_| "Invalid sign-in URL")?;
    if parsed.scheme() != "https" || !parsed.has_host() {
        return Err("Sign-in URLs must use HTTPS");
    }
    tauri::async_runtime::spawn_blocking(move || open_browser(parsed.as_str()))
        .await
        .map_err(|_| "Could not open the browser")?
}

fn open_browser(url: &str) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    let (program, args) = ("open", &["--", url][..]);
    #[cfg(target_os = "linux")]
    let (program, args) = ("xdg-open", &[url][..]);
    // Explorer hands HTTPS URLs to the registered handler without cmd.exe.
    #[cfg(target_os = "windows")]
    let (program, args) = ("explorer.exe", &[url][..]);

    let status = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| "Could not open the browser")?;
    // Explorer can delegate to an existing process and exit with code 1.
    if status.success() || (cfg!(target_os = "windows") && status.code() == Some(1)) {
        Ok(())
    } else {
        Err("Could not open the browser")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_non_https_urls() {
        assert_eq!(
            sign_in_open_browser("http://example.com".into()).await,
            Err("Sign-in URLs must use HTTPS")
        );
        assert_eq!(
            sign_in_open_browser("not a url".into()).await,
            Err("Invalid sign-in URL")
        );
    }
}
