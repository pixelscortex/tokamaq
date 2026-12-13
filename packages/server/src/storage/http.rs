use super::{
    Claim, Error, UploadLease, UploadRecord, UploadState, declared_type, inspect, now, part_size,
    records::{RESUME_WINDOW_MS, START_WINDOW_MS},
    unlink,
};
use crate::Server;
use axum::{
    body::Body,
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde_json::json;
use std::{io, path::Path, sync::Arc};
use tokio::{
    fs::{File, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tokio_util::{io::ReaderStream, task::TaskTracker};

pub(crate) const UPLOAD: &str = "/storage/uploads/{token}";
pub(crate) const CONTROL: &str = "/storage/control/uploads";
pub(crate) const FILE: &str = "/storage/files/{id}";

pub(crate) async fn head(server: &Server, token: String) -> Response {
    let record = match server.upload_record(token).await {
        Ok(record) => record,
        Err(error) => return storage_error(error),
    };
    if expired(&record, false) {
        return StatusCode::GONE.into_response();
    }
    upload_offset(server, &record, StatusCode::NO_CONTENT).await
}

pub(crate) async fn write(
    server: Arc<Server>,
    uploads: &TaskTracker,
    token: String,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let first = method == Method::POST;
    let lease = match server.claim_upload(token).await {
        Ok(Claim::Acquired(lease)) => lease,
        Ok(Claim::Busy(record)) => {
            return upload_offset(&server, &record, StatusCode::CONFLICT).await;
        }
        Err(Error::UploadNotFound) if first => return StatusCode::GONE.into_response(),
        Err(error) => return storage_error(error),
    };
    // Let a lost connection settle the bytes already received and let a lost
    // response leave publication uninterrupted.
    match uploads
        .spawn(upload(server, lease, first, headers, body))
        .await
    {
        Ok(response) => response,
        Err(error) => internal(error),
    }
}

fn expired(record: &UploadRecord, first: bool) -> bool {
    let window = if !first && record.has_started() {
        RESUME_WINDOW_MS
    } else {
        START_WINDOW_MS
    };
    record.state == UploadState::Failed || now().saturating_sub(record.created_at) >= window
}

async fn upload_offset(server: &Server, record: &UploadRecord, status: StatusCode) -> Response {
    match part_size(&server.storage_folder.part(&record.id)).await {
        Ok(size) => offset_response(status, size, record.length),
        Err(error) => internal(error),
    }
}

fn offset_response(status: StatusCode, received: u64, length: Option<u64>) -> Response {
    let mut response = Response::builder()
        .status(status)
        .header("upload-offset", received);
    if let Some(length) = length {
        response = response.header("upload-length", length);
    }
    response.body(Body::empty()).unwrap_or_else(internal)
}

async fn upload(
    server: Arc<Server>,
    mut lease: UploadLease,
    first: bool,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let record = &mut lease.record;
    if expired(record, first) {
        return StatusCode::GONE.into_response();
    }
    let part = server.storage_folder.part(&record.id);
    let size = match part_size(&part).await {
        Ok(size) => size,
        Err(error) => return failed(&server, record, &part, internal(error)).await,
    };
    let started = record.has_started() || size != 0;
    if first == started {
        return offset_response(StatusCode::CONFLICT, size, record.length);
    }
    let body_length =
        header_str(&headers, header::CONTENT_LENGTH).and_then(|value| value.parse::<u64>().ok());
    if first {
        if let Err(response) = begin_upload(&server, record, &part, &headers, body_length).await {
            return response;
        }
    } else {
        let Some(offset) = number_header(&headers, "upload-offset") else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        if offset != size {
            return offset_response(StatusCode::CONFLICT, size, record.length);
        }
    }
    record.received = size;
    let limit = record
        .length
        .unwrap_or(record.rules.max_size)
        .min(record.rules.max_size);
    if size > limit || body_length.is_some_and(|length| length > limit - size) {
        return refuse(&server, record, &part, StatusCode::PAYLOAD_TOO_LARGE).await;
    }
    match receive(
        &part,
        body,
        limit,
        &mut record.received,
        &lease.active.cancelled,
    )
    .await
    {
        Ok(()) => {}
        Err(UploadError::TooLarge) => {
            return refuse(&server, record, &part, StatusCode::PAYLOAD_TOO_LARGE).await;
        }
        Err(UploadError::Interrupted) => {
            return settle(
                &server,
                record,
                &part,
                StatusCode::BAD_REQUEST.into_response(),
            )
            .await;
        }
        Err(UploadError::Removed) => {
            discard(&part).await;
            return StatusCode::GONE.into_response();
        }
        Err(UploadError::Io(error)) => {
            return failed(&server, record, &part, internal(error)).await;
        }
    }
    if record.length.is_some_and(|length| record.received < length) {
        let response = offset_response(StatusCode::NO_CONTENT, record.received, record.length);
        return settle(&server, record, &part, response).await;
    }
    publish(&server, record, &part).await
}

async fn begin_upload(
    server: &Server,
    record: &mut UploadRecord,
    part: &Path,
    headers: &HeaderMap,
    body_length: Option<u64>,
) -> Result<(), Response> {
    let length = if headers.contains_key("upload-length") {
        let Some(length) = number_header(headers, "upload-length") else {
            return Err(StatusCode::BAD_REQUEST.into_response());
        };
        Some(length)
    } else {
        body_length
    };
    record.started = true;
    record.length = length.filter(|&length| length <= i64::MAX as u64);
    record.declared_type = declared_type(header_str(headers, header::CONTENT_TYPE));
    if record.rules.name.is_none() {
        record.rules.name = headers
            .get("x-file-name")
            .and_then(|value| std::str::from_utf8(value.as_bytes()).ok())
            .map(str::to_owned);
    }
    if length.is_some_and(|length| length > record.rules.max_size) {
        return Err(refuse(server, record, part, StatusCode::PAYLOAD_TOO_LARGE).await);
    }
    // Preserve the total and declared metadata even if the process stops
    // before the first body has been fully received.
    server
        .record_upload_progress(record.clone())
        .await
        .map_err(storage_error)
}

async fn publish(server: &Server, record: &mut UploadRecord, part: &Path) -> Response {
    let file = match inspect(record, part).await {
        Ok(Some(file)) => file,
        Ok(None) => {
            return refuse(server, record, part, StatusCode::UNSUPPORTED_MEDIA_TYPE).await;
        }
        Err(error) => return failed(server, record, part, internal(error)).await,
    };
    let id = file.id.clone();
    if let Err(error) = super::publish(&server.storage_folder, part, file, |file| {
        server.finish_upload(&record.id, file)
    })
    .await
    {
        return failed(server, record, part, storage_error(error)).await;
    }
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "id": id }).to_string(),
    )
        .into_response()
}

fn number_header(headers: &HeaderMap, name: &'static str) -> Option<u64> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

enum UploadError {
    TooLarge,
    Interrupted,
    Removed,
    Io(io::Error),
}

impl From<io::Error> for UploadError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

async fn receive(
    part: &Path,
    body: Body,
    limit: u64,
    received: &mut u64,
    cancelled: &tokio_util::sync::CancellationToken,
) -> Result<(), UploadError> {
    // The lease covers opening and closing the file, so maintenance can await
    // its release before unlinking the part.
    let mut file = OpenOptions::new()
        .append(true)
        .create(true)
        .open(part)
        .await?;
    let mut chunks = body.into_data_stream();
    let complete = loop {
        let chunk = tokio::select! {
            biased;
            _ = cancelled.cancelled() => {
                file.flush().await?;
                return Err(UploadError::Removed);
            }

            chunk = chunks.next() => chunk,
        };
        let chunk = match chunk {
            None => break true,
            Some(Err(_)) => break false,
            Some(Ok(chunk)) => chunk,
        };
        if chunk.len() as u64 > limit - *received {
            file.flush().await?;
            return Err(UploadError::TooLarge);
        }
        file.write_all(&chunk).await?;
        *received += chunk.len() as u64;
    };
    file.flush().await?;
    file.sync_data().await?;
    if complete {
        Ok(())
    } else {
        Err(UploadError::Interrupted)
    }
}

async fn settle(
    server: &Server,
    record: &UploadRecord,
    part: &Path,
    response: Response,
) -> Response {
    match server.record_upload_progress(record.clone()).await {
        Ok(()) => response,
        Err(Error::Gone) => {
            discard(part).await;
            StatusCode::GONE.into_response()
        }
        Err(error) => storage_error(error),
    }
}

async fn failed(
    server: &Server,
    record: &mut UploadRecord,
    part: &Path,
    response: Response,
) -> Response {
    record.state = UploadState::Failed;
    record.received = 0;
    let settled = settle(server, record, part, response).await;
    discard(part).await;
    settled
}

async fn refuse(
    server: &Server,
    record: &mut UploadRecord,
    part: &Path,
    status: StatusCode,
) -> Response {
    // Commit the refusal before discarding bytes so a restart cannot revive it.
    record.state = UploadState::Failed;
    record.received = 0;
    let response = settle(server, record, part, status.into_response()).await;
    if response.status() == status {
        discard(part).await;
    }
    response
}

async fn discard(path: &Path) {
    if let Err(error) = unlink(path).await {
        eprintln!("Could not discard storage file {}: {error}", path.display());
    }
}

async fn redirect_broker_download(broker: &super::StorageBroker, id: &str) -> Response {
    match broker.presign_get(id).await {
        Ok(presigned_url) => Response::builder()
            .status(StatusCode::TEMPORARY_REDIRECT)
            .header(header::LOCATION, presigned_url)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::empty())
            .unwrap_or_else(internal),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            StatusCode::NOT_FOUND.into_response()
        }
        Err(error) => internal(error),
    }
}

pub(crate) async fn get(server: &Server, id: &str, method: Method, headers: HeaderMap) -> Response {
    let record = match server.storage_file(id).await {
        Ok(Some(record)) => record,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return storage_error(error),
    };
    if let Some(broker) = server.storage_folder.broker()
        && method == Method::GET
        && record.size > 0
    {
        return redirect_broker_download(broker, id).await;
    }
    let local_file = if server.storage_folder.broker().is_none() {
        match File::open(server.storage_folder.blob(id)).await {
            Ok(file) => Some(file),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return StatusCode::NOT_FOUND.into_response();
            }
            Err(error) => return internal(error),
        }
    } else {
        None
    };
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, record.content_type)
        .header(
            header::CONTENT_DISPOSITION,
            disposition(record.name.as_deref()),
        )
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, format!("\"{}\"", record.sha256))
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, "sandbox")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Accept-Ranges, Content-Disposition, Content-Range, ETag",
        );
    let (start, len) = if headers.contains_key(header::RANGE) {
        let mut ranges = headers.get_all(header::RANGE).iter();
        let range = ranges
            .next()
            .and_then(|value| value.to_str().ok())
            .and_then(|value| byte_range(value, record.size));
        match range.filter(|_| ranges.next().is_none()) {
            Some((start, end)) => {
                response = response.status(StatusCode::PARTIAL_CONTENT).header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{}", record.size),
                );
                (start, end - start + 1)
            }
            None => {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [
                        (header::CONTENT_RANGE, format!("bytes */{}", record.size)),
                        (header::ACCEPT_RANGES, "bytes".into()),
                    ],
                )
                    .into_response();
            }
        }
    } else {
        (0, record.size)
    };
    let body = match open_download_body(server, id, method, local_file, start, len).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    response
        .header(header::CONTENT_LENGTH, len)
        .body(body)
        .unwrap_or_else(internal)
}

async fn open_download_body(
    server: &Server,
    id: &str,
    method: Method,
    mut local_file: Option<File>,
    start: u64,
    len: u64,
) -> Result<Body, Response> {
    if method == Method::HEAD || len == 0 {
        return Ok(Body::empty());
    }
    if let Some(broker) = server.storage_folder.broker() {
        return match broker.fetch_range(id, start, len).await {
            Ok(upstream) => Ok(Body::from_stream(upstream.bytes_stream())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                Err(StatusCode::NOT_FOUND.into_response())
            }
            Err(error) => Err(internal(error)),
        };
    }
    let mut file = local_file.take().expect("local storage file");
    if start != 0
        && let Err(error) = file.seek(io::SeekFrom::Start(start)).await
    {
        return Err(internal(error));
    }
    Ok(Body::from_stream(ReaderStream::new(file.take(len))))
}

fn byte_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (unit, range) = value.split_once('=')?;
    if size == 0 || !unit.eq_ignore_ascii_case("bytes") || range.contains(',') {
        return None;
    }
    let (start, end) = range.trim().split_once('-')?;
    if start.is_empty() {
        let suffix = decimal(end)?;
        return (suffix != 0).then(|| (size.saturating_sub(suffix), size - 1));
    }
    let start = decimal(start)?;
    let end = if end.is_empty() {
        size - 1
    } else {
        decimal(end)?.min(size - 1)
    };
    (start <= end).then_some((start, end))
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() {
        return None;
    }
    value.bytes().try_fold(0_u64, |number, digit| {
        digit.is_ascii_digit().then(|| {
            number
                .saturating_mul(10)
                .saturating_add(u64::from(digit - b'0'))
        })
    })
}

fn disposition(name: Option<&str>) -> String {
    let Some(name) = name else {
        return "attachment".into();
    };
    // Do not let an uploaded name inject parameters, paths or response headers.
    let fallback: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}

fn header_str(headers: &HeaderMap, name: impl header::AsHeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

pub(crate) fn storage_error(error: Error) -> Response {
    match error {
        Error::PathTaken => StatusCode::CONFLICT.into_response(),
        Error::UploadNotFound => StatusCode::NOT_FOUND.into_response(),
        Error::Gone => StatusCode::GONE.into_response(),
        Error::Service(crate::Error::Closed | crate::Error::Overloaded) => {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
        other => internal(other),
    }
}

fn internal(error: impl std::fmt::Display) -> Response {
    eprintln!("File storage: {error}");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}
