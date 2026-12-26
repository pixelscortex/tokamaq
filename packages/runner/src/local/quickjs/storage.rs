use anyhow::{Context, Result, bail, ensure};
use futures_util::stream;
use reqwest::{Body, Client, Method, Response, StatusCode, Url, header};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::FileExt;
#[cfg(windows)]
use std::os::windows::fs::FileExt;
use std::{
    future::Future,
    io,
    path::Path,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{fs::File, io::AsyncWriteExt};

// Stay under Fly Replay's 1 MiB request ceiling so chunked uploads route cleanly
// through dynamic edge routers while keeping per-chunk overhead modest.
const REQUEST_BYTES: u64 = 512 * 1024;
const BUFFER_BYTES: u64 = 64 * 1024;
const RETRY_LIMIT: u32 = 4;

pub(super) async fn transfer<F>(
    name: &str,
    payload: &Value,
    call: impl Fn(&'static str, Value) -> F,
    origin: impl Future<Output = Result<String, String>>,
) -> Result<Value>
where
    F: Future<Output = Result<Value, String>>,
{
    let path = Path::new(text(payload, "localPath")?);
    ensure!(
        path.is_absolute(),
        "Storage requires an absolute local path"
    );
    let origin = server_origin(&origin.await.map_err(anyhow::Error::msg)?)?;
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(120))
        .build()
        .context("Could not initialize the storage HTTP client")?;

    if name == "storage.uploadFile" {
        let metadata = tokio::fs::metadata(path)
            .await
            .context("Could not read local upload file metadata")?;
        ensure!(
            metadata.is_file(),
            "The local upload path must point to a regular file"
        );
        let file = File::open(path)
            .await
            .context("Could not open local upload file")?;
        let metadata = file
            .metadata()
            .await
            .context("Could not read the opened upload file metadata")?;
        let content_type = mime_guess::from_path(path).first_or_octet_stream();
        let name = match payload.get("name") {
            Some(name) => name.as_str().context("Expected name to be a string")?,
            None => path
                .file_name()
                .and_then(|name| name.to_str())
                .context("The local upload file name is not valid UTF-8; supply a name")?,
        };
        let mut options = json!({"field":text(payload, "field")?, "name":name, "recover":true});
        if let Some(path) = payload.get("path") {
            options["path"] = path.clone();
        }
        let opened = call("storage.upload", options)
            .await
            .map_err(anyhow::Error::msg)?;
        let url = storage_url(&origin, text(&opened, "url")?, "/storage/uploads/")?;
        let id = text(&opened, "id")?;
        upload(
            &client,
            url,
            &Arc::new(file.into_std().await),
            metadata.len(),
            id,
            content_type.as_ref(),
            &call,
        )
        .await?;
        Ok(json!(id))
    } else {
        let id = text(payload, "id")?;
        let value = call("storage.get", json!({"id":id}))
            .await
            .map_err(anyhow::Error::msg)?;
        ensure!(
            !value.is_null(),
            "Storage file not found for this plugin: {id}"
        );
        let record: Download =
            serde_json::from_value(value).context("Invalid storage file record")?;
        let url = storage_url(&origin, &format!("/storage/files/{id}"), "/storage/files/")?;
        download(&client, url, path, record).await?;
        Ok(Value::Null)
    }
}

fn text<'a>(payload: &'a Value, key: &str) -> Result<&'a str> {
    payload[key]
        .as_str()
        .with_context(|| format!("Expected storage {key} to be a string"))
}

fn server_origin(address: &str) -> Result<Url> {
    let mut url =
        Url::parse(address).map_err(|_| anyhow::anyhow!("Invalid storage server origin"))?;
    ensure!(
        url.has_host() && url.username().is_empty() && url.password().is_none(),
        "Invalid storage server origin"
    );
    match url.scheme() {
        "ws" => url
            .set_scheme("http")
            .map_err(|_| anyhow::anyhow!("Invalid storage server scheme"))?,
        "wss" => url
            .set_scheme("https")
            .map_err(|_| anyhow::anyhow!("Invalid storage server scheme"))?,
        "http" | "https" => {}
        _ => bail!("Storage requires an HTTP or HTTPS server origin"),
    }
    let path = url.path().trim_end_matches('/');
    let prefix = path
        .strip_suffix("/ws")
        .or_else(|| path.strip_suffix(server::machine_wire::PATH))
        .unwrap_or(path);
    let normalized = if prefix.is_empty() || prefix == "/" {
        "/".to_owned()
    } else if let Some(id) = prefix.strip_prefix("/w/")
        && !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        format!("{prefix}/")
    } else {
        "/".to_owned()
    };
    url.set_path(&normalized);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn storage_url(origin: &Url, path: &str, prefix: &str) -> Result<Url> {
    ensure!(
        path.strip_prefix(prefix)
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|ch| ch.is_ascii_hexdigit())),
        "Invalid storage resource path from server"
    );
    let relative = path.trim_start_matches('/');
    origin
        .join(relative)
        .context("Invalid storage resource URL")
}

#[derive(Default)]
struct Retries(u32);

impl Retries {
    async fn wait(&mut self, reason: &str) -> Result<()> {
        ensure!(self.0 < RETRY_LIMIT, "{reason} after {RETRY_LIMIT} retries");
        tokio::time::sleep(Duration::from_millis(100 * (1 << self.0))).await;
        self.0 += 1;
        Ok(())
    }
}

fn upload_offset(response: &Response, size: u64) -> Result<u64> {
    response
        .headers()
        .get("upload-offset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .filter(|offset| *offset <= size)
        .context("Invalid storage upload offset")
}

async fn upload<F>(
    client: &Client,
    url: Url,
    file: &Arc<std::fs::File>,
    size: u64,
    id: &str,
    content_type: &str,
    call: &impl Fn(&'static str, Value) -> F,
) -> Result<()>
where
    F: Future<Output = Result<Value, String>>,
{
    let mut first = true;
    let mut offset = 0;
    let mut retries = Retries::default();
    loop {
        // Open with headers only so the server can refuse an oversized file
        // before a request body is in flight.
        let length = if first {
            0
        } else {
            (size - offset).min(REQUEST_BYTES)
        };
        let (body, read_error) = upload_body(file, offset, length);
        let request = if first {
            client
                .post(url.clone())
                .header("upload-length", size)
                .header(header::CONTENT_TYPE, content_type)
        } else {
            client.patch(url.clone()).header("upload-offset", offset)
        };
        let response = request
            .header(header::CONTENT_LENGTH, length)
            .body(body)
            .send()
            .await;
        if let Some(error) = read_error.get() {
            bail!("Could not read the local upload file: {error}");
        }
        let reason = match upload_reply(response, id, size).await? {
            UploadReply::Complete => return Ok(()),
            UploadReply::Partial(next) => {
                ensure!(
                    next == offset + length && next < size,
                    "Unexpected storage upload offset"
                );
                offset = next;
                first = false;
                retries = Retries::default();
                continue;
            }
            UploadReply::Retry(reason) => reason,
        };
        retries.wait(reason).await?;
        match upload_progress(client, &url, size, &mut retries).await? {
            UploadProgress::Opened => {
                first = true;
                offset = 0;
            }
            UploadProgress::Started(next) => {
                first = false;
                offset = next;
            }
            UploadProgress::Gone => {
                // Publication removes the upload token before returning its
                // response. Confirm the reserved ID through the plugin scope.
                let record = call("storage.get", json!({"id":id}))
                    .await
                    .map_err(anyhow::Error::msg)?;
                ensure!(
                    record["id"] == id && record["size"].as_u64() == Some(size),
                    "Storage upload disappeared before its completion could be confirmed"
                );
                return Ok(());
            }
        }
    }
}

enum UploadReply {
    Complete,
    Partial(u64),
    Retry(&'static str),
}

async fn upload_reply(
    response: reqwest::Result<Response>,
    id: &str,
    size: u64,
) -> Result<UploadReply> {
    let Ok(response) = response else {
        return Ok(UploadReply::Retry(
            "Storage upload connection was interrupted",
        ));
    };
    Ok(match response.status() {
        StatusCode::OK => match upload_id(response).await? {
            Some(published) => {
                ensure!(published == id, "Storage returned an unexpected file ID");
                UploadReply::Complete
            }
            None => UploadReply::Retry("Storage upload response was interrupted"),
        },
        StatusCode::NO_CONTENT => UploadReply::Partial(upload_offset(&response, size)?),
        StatusCode::CONFLICT if !response.headers().contains_key("upload-offset") => {
            bail!("Storage upload conflict (HTTP 409): a file already exists at that path");
        }
        StatusCode::CONFLICT => {
            UploadReply::Retry("Storage upload offset or writer conflict (HTTP 409)")
        }
        StatusCode::BAD_REQUEST => {
            UploadReply::Retry("Storage upload was interrupted or rejected (HTTP 400)")
        }
        status if transient(status) => {
            UploadReply::Retry("Storage server temporarily unavailable during upload")
        }
        status => return Err(upload_error(status)),
    })
}

enum UploadProgress {
    Opened,
    Started(u64),
    Gone,
}

async fn upload_progress(
    client: &Client,
    url: &Url,
    size: u64,
    retries: &mut Retries,
) -> Result<UploadProgress> {
    loop {
        let response = match client.head(url.clone()).send().await {
            Ok(response) if !transient(response.status()) => response,
            _ => {
                retries
                    .wait("Could not check storage upload progress")
                    .await?;
                continue;
            }
        };
        return match response.status() {
            StatusCode::NO_CONTENT => {
                let offset = upload_offset(&response, size)?;
                if response.headers().contains_key("upload-length") {
                    Ok(UploadProgress::Started(offset))
                } else {
                    ensure!(offset == 0, "Invalid offset for an unopened storage upload");
                    Ok(UploadProgress::Opened)
                }
            }
            StatusCode::NOT_FOUND => Ok(UploadProgress::Gone),
            status => Err(upload_error(status)),
        };
    }
}

fn upload_body(
    file: &Arc<std::fs::File>,
    offset: u64,
    length: u64,
) -> (Body, Arc<OnceLock<io::Error>>) {
    let file = file.clone();
    let read_error = Arc::new(OnceLock::new());
    let errors = read_error.clone();
    let bytes = stream::try_unfold((offset, length), move |(offset, remaining)| {
        let file = file.clone();
        let errors = errors.clone();
        async move {
            if remaining == 0 {
                return Ok(None);
            }
            let length = remaining.min(BUFFER_BYTES);
            // A cancelled request may leave a disk read in flight. Positional
            // reads keep that request from moving the new request's offset.
            let result = tokio::task::spawn_blocking(move || {
                let mut bytes = vec![0; length as usize];
                read_upload_chunk(&file, &mut bytes, offset)?;
                Ok::<_, io::Error>(bytes)
            })
            .await
            .map_err(io::Error::other)
            .and_then(|result| result);
            match result {
                Ok(bytes) => Ok(Some((bytes, (offset + length, remaining - length)))),
                Err(error) => {
                    let kind = error.kind();
                    let _ = errors.set(error);
                    Err(io::Error::from(kind))
                }
            }
        }
    });
    (Body::wrap_stream(bytes), read_error)
}

#[cfg(unix)]
fn read_upload_chunk(file: &std::fs::File, bytes: &mut [u8], offset: u64) -> io::Result<()> {
    file.read_exact_at(bytes, offset)
}

#[cfg(windows)]
fn read_upload_chunk(
    file: &std::fs::File,
    mut bytes: &mut [u8],
    mut offset: u64,
) -> io::Result<()> {
    while !bytes.is_empty() {
        match file.seek_read(bytes, offset) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::UnexpectedEof)),
            Ok(count) => {
                bytes = &mut bytes[count..];
                offset += count as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

async fn upload_id(mut response: Response) -> Result<Option<String>> {
    #[derive(Deserialize)]
    struct Receipt {
        id: String,
    }

    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                ensure!(
                    body.len() + chunk.len() <= 256,
                    "Invalid storage upload response size"
                );
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Ok(None),
        }
    }
    if body.is_empty() {
        return Ok(None);
    }
    let receipt: Receipt =
        serde_json::from_slice(&body).context("Invalid storage upload response")?;
    Ok(Some(receipt.id))
}

fn transient(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT
    )
}

fn upload_error(status: StatusCode) -> anyhow::Error {
    let reason = match status {
        StatusCode::PAYLOAD_TOO_LARGE => "the file exceeds the field's size limit",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "the field does not accept this file type",
        StatusCode::CONFLICT => "the upload conflicts with existing storage",
        StatusCode::GONE | StatusCode::NOT_FOUND => "the upload is no longer available",
        _ => "the server rejected the file",
    };
    anyhow::anyhow!("Storage upload failed (HTTP {}): {reason}", status.as_u16())
}

#[derive(Deserialize)]
struct Download {
    size: u64,
    sha256: String,
}

fn redirect_target(response: &Response) -> Result<Url> {
    let location = response
        .headers()
        .get(header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .context("Storage redirect missing Location header")?;
    let redirect_url = Url::parse(location).context("Invalid storage redirect URL")?;
    let is_loopback_http = redirect_url.scheme() == "http"
        && redirect_url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
    ensure!(
        redirect_url.scheme() == "https" || is_loopback_http,
        "Refusing insecure storage redirect URL"
    );
    Ok(redirect_url)
}

async fn send_download_request(client: &Client, url: &Url, start: u64) -> Result<Option<Response>> {
    let build = |target: Url| {
        let mut req = client
            .request(Method::GET, target)
            .header(header::ACCEPT_ENCODING, "identity");
        if start != 0 {
            req = req.header(header::RANGE, format!("bytes={start}-"));
        }
        req
    };
    let response = match build(url.clone()).send().await {
        Ok(response) if !transient(response.status()) => response,
        _ => return Ok(None),
    };
    if response.status() != StatusCode::TEMPORARY_REDIRECT {
        return Ok(Some(response));
    }
    let next_url = redirect_target(&response)?;
    match build(next_url).send().await {
        Ok(res) if !transient(res.status()) => Ok(Some(res)),
        _ => Ok(None),
    }
}

async fn download(client: &Client, url: Url, path: &Path, record: Download) -> Result<()> {
    let parent = path.parent().context("Expected a destination file path")?;
    let (file, temp) = tempfile::Builder::new()
        .prefix(".tokamaq-download-")
        .tempfile_in(parent)
        .context("Could not create a temporary file in the destination folder")?
        .into_parts();
    let mut file = File::from_std(file);
    let mut hash = Sha256::new();
    let mut offset = 0;
    let mut retries = Retries::default();

    loop {
        let start = offset;
        let Some(mut response) = send_download_request(client, &url, start).await? else {
            retries
                .wait("Storage download connection was interrupted")
                .await?;
            continue;
        };
        check_download_response(&response, start, record.size)?;
        let complete = loop {
            match response.chunk().await {
                Ok(Some(bytes)) => {
                    ensure!(
                        bytes.len() as u64 <= record.size - offset,
                        "Storage download exceeds the recorded size"
                    );
                    file.write_all(&bytes)
                        .await
                        .context("Could not write the temporary download file")?;
                    hash.update(&bytes);
                    offset += bytes.len() as u64;
                }
                Ok(None) => break offset == record.size,
                Err(_) => break false,
            }
        };
        if complete {
            break;
        }
        ensure!(
            offset < record.size,
            "Storage download connection failed before the response finished"
        );
        if offset > start {
            retries = Retries::default();
        }
        retries
            .wait("Storage download was interrupted or had a short read")
            .await?;
    }
    ensure!(
        format!("{:x}", hash.finalize()) == record.sha256,
        "Storage download SHA-256 mismatch"
    );
    file.flush()
        .await
        .context("Could not flush the temporary download file")?;
    file.sync_all()
        .await
        .context("Could not sync the temporary download file")?;
    drop(file);
    temp.persist(path)
        .context("Could not rename the completed download to its destination")?;
    Ok(())
}

fn check_download_response(response: &Response, start: u64, size: u64) -> Result<()> {
    let expected_status = if start == 0 {
        StatusCode::OK
    } else {
        StatusCode::PARTIAL_CONTENT
    };
    ensure!(
        response.status() == expected_status,
        "Storage download failed (HTTP {})",
        response.status().as_u16()
    );
    if start != 0 {
        let expected = format!("bytes {start}-{}/{}", size - 1, size);
        ensure!(
            response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                == Some(&expected),
            "Storage server returned the wrong download range"
        );
    }
    Ok(())
}
