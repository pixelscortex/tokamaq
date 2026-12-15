use super::{Head, Result, ensure, hash};
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

#[derive(Clone)]
pub(super) struct Broker {
    base: String,
    token: String,
    client: Client,
}

#[derive(Deserialize)]
pub(super) struct State {
    pub workspace: String,
    pub initialize: bool,
    pub head: Option<Head>,
}

#[derive(Deserialize)]
struct Signed {
    url: String,
}

const MAX_BLOB: usize = 128 * 1024 * 1024;
impl Broker {
    pub fn new(base: String, token: String) -> Result<Self> {
        let url = reqwest::Url::parse(&base)?;
        ensure!(
            !token.is_empty()
                && (url.scheme() == "https"
                    || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))),
            "invalid backup broker"
        );
        Ok(Self {
            base: format!("{}/backup", base.trim_end_matches('/')),
            token,
            client: Client::builder()
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }
    pub async fn state(&self) -> Result<State> {
        Ok(self
            .client
            .get(format!("{}/head", self.base))
            .bearer_auth(&self.token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
    pub async fn commit(&self, head: &Head) -> Result<()> {
        self.client
            .post(format!("{}/commit", self.base))
            .bearer_auth(&self.token)
            .json(head)
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    async fn sign(&self, method: &str, key: &str, size: usize) -> Result<String> {
        let reply: Signed = self
            .client
            .post(format!("{}/blob", self.base))
            .bearer_auth(&self.token)
            .json(&json!({"hash":key,"method":method,"size":size}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(reply.url)
    }
    pub async fn put(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        ensure!(bytes.len() <= MAX_BLOB, "backup blob too large");
        let url = self.sign("PUT", key, bytes.len()).await?;
        let response = self
            .client
            .put(url)
            .body(bytes)
            .send()
            .await
            .map_err(reqwest::Error::without_url)?;
        ensure!(
            response.status().is_success(),
            "backup upload failed ({})",
            response.status()
        );
        Ok(())
    }
    pub async fn download(&self, key: &str) -> Result<Vec<u8>> {
        let url = self.sign("GET", key, 0).await?;
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(reqwest::Error::without_url)?;
        ensure!(
            response.status().is_success(),
            "backup download failed ({})",
            response.status()
        );
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(reqwest::Error::without_url)?
        {
            ensure!(
                bytes.len() + chunk.len() <= MAX_BLOB,
                "backup blob exceeds limit"
            );
            bytes.extend_from_slice(&chunk);
        }
        ensure!(hash(&bytes) == key, "backup checksum mismatch");
        Ok(bytes)
    }
}
