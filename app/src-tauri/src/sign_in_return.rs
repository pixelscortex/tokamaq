use std::{
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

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

#[tauri::command]
pub async fn platform_sign_in(
    window: tauri::Window,
    platform_url: String,
    state: String,
) -> Result<String, String> {
    let base = validate_platform_url(&platform_url)?;
    if state.len() < 8
        || !state
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("Invalid sign-in state".into());
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Could not start local sign-in listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read listener address: {e}"))?
        .port();

    let mut redirect = tauri::Url::parse(&format!("http://127.0.0.1:{port}/callback"))
        .map_err(|e| e.to_string())?;
    redirect.query_pairs_mut().append_pair("state", &state);

    let mut auth_url = tauri::Url::parse(&format!("{base}/auth/login"))
        .map_err(|e| format!("Invalid platform login URL: {e}"))?;
    auth_url
        .query_pairs_mut()
        .append_pair("desktop_redirect", redirect.as_str());

    let url_to_open = auth_url.to_string();
    tauri::async_runtime::spawn_blocking(move || open_browser(&url_to_open))
        .await
        .map_err(|_| "Could not open the browser".to_owned())?
        .map_err(str::to_owned)?;

    let token = tokio::time::timeout(Duration::from_secs(300), accept_callback(listener, &state))
        .await
        .map_err(|_| "Sign-in timed out. Please try again.".to_owned())??;

    let _ = window.set_focus();
    Ok(token)
}

fn validate_platform_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "Invalid platform URL".to_owned())?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Platform URL must include a host".to_owned())?;
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "::1");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        return Err("Platform URL must use HTTPS".to_owned());
    }
    Ok(trimmed.to_owned())
}

async fn accept_callback(listener: TcpListener, expected_state: &str) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("Sign-in callback failed: {e}"))?;
        let mut buf = vec![0u8; 16 * 1024];
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            continue;
        }
        let request = String::from_utf8_lossy(&buf[..n]);
        let Some(first_line) = request.lines().next() else {
            continue;
        };
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        if method != "GET" || !target.starts_with("/callback") {
            let _ = stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            continue;
        }
        match parse_callback_token(target, expected_state) {
            Ok(token) => {
                let html = "<!doctype html><html><head><meta charset='utf-8'><title>Tokamaq</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0d10;color:#eceef2;font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}.card{text-align:center;padding:32px;border:1px solid #22252d;border-radius:12px;background:#13151b}h1{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0;color:#9aa1b2}</style></head><body><div class='card'><h1>Signed in to Tokamaq</h1><p>You can close this tab and return to the desktop app.</p></div></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
                    html.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                return Ok(token);
            }
            Err(reason) => {
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reason}",
                    reason.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                return Err(reason);
            }
        }
    }
}

fn parse_callback_token(target: &str, expected_state: &str) -> Result<String, String> {
    let parsed = tauri::Url::parse(&format!("http://127.0.0.1{target}"))
        .map_err(|_| "Malformed sign-in callback".to_owned())?;
    let mut state = None;
    let mut token = None;
    for (k, v) in parsed.query_pairs() {
        if k == "state" {
            state = Some(v.into_owned());
        } else if k == "token" {
            token = Some(v.into_owned());
        }
    }
    if state.as_deref() != Some(expected_state) {
        return Err("Sign-in state mismatch".to_owned());
    }
    token
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| "Missing session token in sign-in callback".to_owned())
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

    #[test]
    fn parses_valid_callback_and_rejects_mismatched_state() {
        assert_eq!(
            parse_callback_token("/callback?state=abc12345&token=sess.sig", "abc12345"),
            Ok("sess.sig".into())
        );
        assert!(parse_callback_token("/callback?state=wrong&token=sess.sig", "abc12345").is_err());
        assert!(parse_callback_token("/callback?state=abc12345", "abc12345").is_err());
    }
}
