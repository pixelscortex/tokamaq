//! Workspace-scoped Storage Broker client.
//! Master object-storage credentials stay on the Control Plane; the workspace node
//! exchanges its scoped broker token for short-lived presigned PUT/GET URLs.

use super::FileRecord;
use serde::{Deserialize, Serialize};
use std::{io, path::Path, time::Duration};
use tokio::fs::File;
use tokio_util::io::ReaderStream;

#[derive(Clone)]
pub(crate) struct StorageBroker {
    base_url: String,
    token: String,
    client: reqwest::Client,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PresignPutRequest<'a> {
    file_id: &'a str,
    size: u64,
    content_type: &'a str,
    sha256: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PresignGetRequest<'a> {
    file_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRequest<'a> {
    file_ids: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfirmPutRequest<'a> {
    file_id: &'a str,
    size: u64,
}

#[derive(Deserialize)]
struct DeleteResponse {
    deleted: usize,
}

const DELETE_BATCH_LIMIT: usize = 100;

#[derive(Deserialize)]
struct PresignResponse {
    url: String,
}

impl StorageBroker {
    pub(crate) fn from_env() -> io::Result<Option<Self>> {
        let Ok(url) = std::env::var("TOKAMAQ_STORAGE_BROKER_URL") else {
            return Ok(None);
        };
        let url = url.trim().trim_end_matches('/').to_owned();
        if url.is_empty() {
            return Ok(None);
        }
        let token = std::env::var("TOKAMAQ_STORAGE_BROKER_TOKEN")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "TOKAMAQ_STORAGE_BROKER_URL requires TOKAMAQ_STORAGE_BROKER_TOKEN",
                )
            })?;
        let parsed = reqwest::Url::parse(&url)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "TOKAMAQ_STORAGE_BROKER_URL must use http or https",
            ));
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(io::Error::other)?;
        Ok(Some(Self {
            base_url: url,
            token,
            client,
        }))
    }

    pub(crate) async fn upload_part(&self, file: &FileRecord, part: &Path) -> io::Result<()> {
        self.upload_blob(&file.id, part, file.size, &file.content_type, &file.sha256)
            .await
    }

    pub(crate) async fn upload_blob(
        &self,
        file_id: &str,
        part: &Path,
        size: u64,
        content_type: &str,
        sha256: &str,
    ) -> io::Result<()> {
        let presigned = self
            .post_json::<_, PresignResponse>(
                "/presign-put",
                &PresignPutRequest {
                    file_id,
                    size,
                    content_type,
                    sha256,
                },
            )
            .await?;
        let handle = File::open(part).await?;
        let body = reqwest::Body::wrap_stream(ReaderStream::new(handle));
        let response = self
            .client
            .put(&presigned.url)
            .header(reqwest::header::CONTENT_LENGTH, size)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(io::Error::other)?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "presigned storage upload failed: HTTP {}",
                response.status()
            )));
        }
        let confirm = self
            .client
            .post(format!("{}/confirm", self.base_url))
            .bearer_auth(&self.token)
            .json(&ConfirmPutRequest { file_id, size })
            .send()
            .await
            .map_err(io::Error::other)?;
        if !confirm.status().is_success() {
            return Err(io::Error::other(format!(
                "storage broker confirm failed: HTTP {}",
                confirm.status()
            )));
        }
        Ok(())
    }

    pub(crate) async fn presign_get(&self, file_id: &str) -> io::Result<String> {
        let presigned = self
            .post_json::<_, PresignResponse>("/presign-get", &PresignGetRequest { file_id })
            .await?;
        Ok(presigned.url)
    }

    pub(crate) async fn fetch_range(
        &self,
        file_id: &str,
        start: u64,
        len: u64,
    ) -> io::Result<reqwest::Response> {
        let presigned = self
            .post_json::<_, PresignResponse>("/presign-get", &PresignGetRequest { file_id })
            .await?;
        let mut request = self.client.get(&presigned.url);
        if len > 0 {
            let end = start.saturating_add(len).saturating_sub(1);
            request = request.header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
        }
        let response = request.send().await.map_err(io::Error::other)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "brokered storage object not found",
            ));
        }
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "presigned storage download failed: HTTP {}",
                response.status()
            )));
        }
        Ok(response)
    }

    pub(crate) async fn read_range(
        &self,
        file_id: &str,
        start: u64,
        len: u64,
    ) -> io::Result<Vec<u8>> {
        let response = self.fetch_range(file_id, start, len).await?;
        let bytes = response.bytes().await.map_err(io::Error::other)?;
        if bytes.len() as u64 != len {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!("expected {len} bytes from storage, got {}", bytes.len()),
            ));
        }
        Ok(bytes.to_vec())
    }

    pub(crate) async fn delete_files(&self, file_ids: &[String]) -> io::Result<()> {
        for chunk in file_ids.chunks(DELETE_BATCH_LIMIT) {
            let response: DeleteResponse = self
                .post_json("/delete", &DeleteRequest { file_ids: chunk })
                .await?;
            if response.deleted != chunk.len() {
                return Err(io::Error::other(format!(
                    "storage broker deleted {} of {} requested files",
                    response.deleted,
                    chunk.len()
                )));
            }
        }
        Ok(())
    }

    async fn post_json<T: Serialize, R: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        body: &T,
    ) -> io::Result<R> {
        let response = self
            .client
            .post(format!("{}{path}", self.base_url))
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .await
            .map_err(io::Error::other)?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "storage broker {path} failed: HTTP {}",
                response.status()
            )));
        }
        response.json::<R>().await.map_err(io::Error::other)
    }
}
