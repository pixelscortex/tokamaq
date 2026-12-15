//! Remote SurrealDB write-through persistence over WebSocket JSON-RPC.
//! Hydrates the workspace's single-owner in-memory store on boot and commits
//! every write transaction atomically to SurrealDB before publishing changes.

use crate::{Error, Id, Object, Result, Table, Value, types::normalize};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value as Json, json};
use std::{collections::BTreeMap, time::Duration};
use tokio::{net::TcpStream, sync::Mutex};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest, http::HeaderValue},
};

#[derive(Clone, Debug)]
pub struct RemoteConfig {
    pub url: String,
    pub namespace: String,
    pub database: String,
    pub username: String,
    pub password: String,
}

impl RemoteConfig {
    pub fn from_env() -> Result<Option<Self>> {
        let Ok(url) = std::env::var("SURREAL_URL") else {
            return Ok(None);
        };
        let url = url.trim().to_owned();
        if url.is_empty() {
            return Ok(None);
        }
        let require = |name: &'static str| -> Result<String> {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| Error::Startup(format!("SURREAL_URL requires {name}")))
        };
        Ok(Some(Self {
            url,
            namespace: require("SURREAL_NS")?,
            database: require("SURREAL_DB")?,
            username: require("SURREAL_USER")?,
            password: require("SURREAL_PASS")?,
        }))
    }
}

use crate::transaction::RemoteWrite;

pub(super) struct HydratedDoc {
    pub id: Id,
    pub creation_time: i64,
    pub fields: Object,
}

struct RpcConn {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl RpcConn {
    async fn connect(config: &RemoteConfig, initialize: bool) -> anyhow::Result<Self> {
        let mut request = config.url.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("json"));
        let parsed = url::Url::parse(&config.url)?;
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("SurrealDB URL missing host"))?;
        let port = parsed
            .port_or_known_default()
            .ok_or_else(|| anyhow::anyhow!("SurrealDB URL missing port"))?;
        // Prefer IPv4 addresses first with a bounded connect timeout so broken IPv6
        // routes do not stall startup for 75s waiting on TCP SYN retries.
        let mut addrs: Vec<std::net::SocketAddr> =
            tokio::net::lookup_host((host, port)).await?.collect();
        addrs.sort_by_key(|addr| {
            if addr.is_ipv4() {
                0
            } else {
                1
            }
        });
        let mut tcp = None;
        let mut last_err = None;
        for addr in addrs {
            match tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(addr)).await {
                Ok(Ok(stream)) => {
                    tcp = Some(stream);
                    break;
                }
                Ok(Err(err)) => last_err = Some(anyhow::Error::from(err)),
                Err(_) => last_err = Some(anyhow::anyhow!("connect to {addr} timed out")),
            }
        }
        let stream = tcp.ok_or_else(|| {
            last_err.unwrap_or_else(|| anyhow::anyhow!("no addresses resolved for {host}:{port}"))
        })?;
        let (ws, _) = tokio_tungstenite::client_async_tls(request, stream).await?;
        let mut conn = Self { ws, next_id: 1 };
        conn.call(
            "signin",
            json!([{
                "ns": config.namespace,
                "db": config.database,
                "user": config.username,
                "pass": config.password,
            }]),
        )
        .await?;
        conn.call("use", json!([config.namespace, config.database]))
            .await?;
        if initialize {
            conn.query(
                "DEFINE TABLE IF NOT EXISTS _tk_docs SCHEMALESS; DEFINE TABLE IF NOT EXISTS _tk_host SCHEMALESS;",
                json!({}),
            )
            .await?;
        }
        Ok(conn)
    }

    async fn call(&mut self, method: &str, params: Json) -> anyhow::Result<Json> {
        let id = self.next_id;
        self.next_id += 1;
        let frame = json!({
            "id": id.to_string(),
            "method": method,
            "params": params,
        });
        self.ws
            .send(Message::Text(frame.to_string().into()))
            .await?;
        while let Some(msg) = self.ws.next().await {
            let msg = msg?;
            let text = match msg {
                Message::Text(text) => text.to_string(),
                Message::Binary(bytes) => String::from_utf8(bytes.to_vec())?,
                Message::Ping(payload) => {
                    self.ws.send(Message::Pong(payload)).await?;
                    continue;
                }
                Message::Pong(_) => continue,
                Message::Close(_) => anyhow::bail!("SurrealDB RPC connection closed"),
                _ => continue,
            };
            let reply: Json = serde_json::from_str(&text)?;
            if reply.get("id").and_then(Json::as_str) != Some(&id.to_string()) {
                continue;
            }
            if let Some(error) = reply.get("error") {
                anyhow::bail!("SurrealDB RPC {method} error: {error}");
            }
            return Ok(reply.get("result").cloned().unwrap_or(Json::Null));
        }
        anyhow::bail!("SurrealDB RPC stream ended before reply")
    }

    async fn query(&mut self, sql: &str, vars: Json) -> anyhow::Result<Vec<Json>> {
        let result = self.call("query", json!([sql, vars])).await?;
        let statements = result
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("unexpected SurrealDB query response"))?;
        let mut outputs = Vec::with_capacity(statements.len());
        for stmt in statements {
            if stmt.get("status").and_then(Json::as_str) != Some("OK") {
                let err = stmt
                    .get("result")
                    .or_else(|| stmt.get("detail"))
                    .cloned()
                    .unwrap_or_else(|| stmt.clone());
                anyhow::bail!("SurrealQL error: {err}");
            }
            outputs.push(stmt.get("result").cloned().unwrap_or(Json::Null));
        }
        Ok(outputs)
    }
}

pub struct RemoteSync {
    config: RemoteConfig,
    conn: Mutex<Option<RpcConn>>,
    initialize: bool,
}

impl RemoteSync {
    pub async fn connect(config: RemoteConfig) -> Result<Self> {
        Self::open(config, true).await
    }

    /// A frozen source must not receive schema or metadata writes during export.
    pub async fn connect_for_export(config: RemoteConfig) -> Result<Self> {
        Self::open(config, false).await
    }

    async fn open(config: RemoteConfig, initialize: bool) -> Result<Self> {
        let conn = RpcConn::connect(&config, initialize)
            .await
            .map_err(|error| Error::Startup(format!("SurrealDB remote connect failed: {error}")))?;
        Ok(Self {
            config,
            conn: Mutex::new(Some(conn)),
            initialize,
        })
    }

    pub async fn query(&self, sql: &str, vars: Json) -> anyhow::Result<Vec<Json>> {
        let mut guard = self.conn.lock().await;
        if let Some(conn) = guard.as_mut() {
            match conn.query(sql, vars.clone()).await {
                Ok(out) => return Ok(out),
                Err(first_error) => {
                    // Reconnect once if the remote instance slept or dropped the socket.
                    if let Ok(mut fresh) = RpcConn::connect(&self.config, self.initialize).await {
                        let retried = fresh.query(sql, vars).await;
                        *guard = Some(fresh);
                        return retried;
                    }
                    *guard = None;
                    return Err(first_error);
                }
            }
        }
        let mut fresh = RpcConn::connect(&self.config, self.initialize).await?;
        let result = fresh.query(sql, vars).await;
        *guard = Some(fresh);
        result
    }

    pub(super) async fn load_all(&self) -> Result<Vec<HydratedDoc>> {
        let outputs = self
            .query(
                "SELECT table, key, creation_time, fields FROM _tk_docs;",
                json!({}),
            )
            .await
            .map_err(Error::Database)?;
        let rows = outputs
            .into_iter()
            .next()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let mut docs = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(table) = row.get("table").and_then(Json::as_str) else {
                continue;
            };
            let Some(key) = row.get("key").and_then(Json::as_str) else {
                continue;
            };
            let creation_time = row.get("creation_time").and_then(Json::as_i64).unwrap_or(0);
            let fields_json = row
                .get("fields")
                .cloned()
                .unwrap_or_else(|| Json::Object(Default::default()));
            let raw_object = crate::json_object(&fields_json)?;
            let Value::Object(fields) = normalize(Value::Object(raw_object), 0)? else {
                return Err(Error::Invalid("hydrated document fields must be an object"));
            };
            let id = Id::new(Table::new(table)?, key)?;
            docs.push(HydratedDoc {
                id,
                creation_time,
                fields,
            });
        }
        Ok(docs)
    }

    pub(super) async fn commit_batch(&self, ops: &BTreeMap<String, RemoteWrite>) -> Result<()> {
        if ops.is_empty() {
            return Ok(());
        }
        let mut sql = String::from("BEGIN TRANSACTION;\n");
        let mut vars = serde_json::Map::new();
        for (idx, (full_id, op)) in ops.iter().enumerate() {
            let id_var = format!("id_{idx}");
            vars.insert(id_var.clone(), Json::String(full_id.clone()));
            match op {
                RemoteWrite::Upsert(doc) => {
                    let row_var = format!("row_{idx}");
                    let mut fields_json = doc.clone().into_json();
                    if let Some(map) = fields_json.as_object_mut() {
                        map.remove("_id");
                        map.remove("_creationTime");
                    }
                    vars.insert(
                        row_var.clone(),
                        json!({
                            "table": doc.id.table().as_str(),
                            "key": doc.id.key(),
                            "creation_time": doc.creation_time,
                            "fields": fields_json,
                        }),
                    );
                    sql.push_str(&format!(
                        "UPSERT type::record('_tk_docs', ${id_var}) CONTENT ${row_var};\n"
                    ));
                }
                RemoteWrite::Delete => {
                    sql.push_str(&format!("DELETE type::record('_tk_docs', ${id_var});\n"));
                }
            }
        }
        sql.push_str("COMMIT TRANSACTION;");
        self.query(&sql, Json::Object(vars))
            .await
            .map_err(Error::Database)?;
        Ok(())
    }

    pub async fn get_host_blob(&self, key: &str) -> anyhow::Result<Option<Json>> {
        let outputs = self
            .query(
                "SELECT VALUE payload FROM ONLY type::record('_tk_host', $key);",
                json!({ "key": key }),
            )
            .await?;
        let val = outputs.into_iter().next().unwrap_or(Json::Null);
        if val.is_null() {
            Ok(None)
        } else {
            Ok(Some(val))
        }
    }

    pub async fn set_host_blob(&self, key: &str, payload: Json) -> anyhow::Result<()> {
        self.query(
            "UPSERT type::record('_tk_host', $key) CONTENT { payload: $payload };",
            json!({ "key": key, "payload": payload }),
        )
        .await?;
        Ok(())
    }

    /// Synchronously persist a host metadata blob, propagating errors before
    /// in-memory state is published. Safe on both multi-thread and current-thread runtimes.
    pub fn set_host_blob_blocking(&self, key: &str, payload: Json) -> std::io::Result<()> {
        if let Ok(handle) = tokio::runtime::Handle::try_current()
            && matches!(
                handle.runtime_flavor(),
                tokio::runtime::RuntimeFlavor::MultiThread
            )
        {
            return tokio::task::block_in_place(|| {
                handle.block_on(self.set_host_blob(key, payload))
            })
            .map_err(std::io::Error::other);
        }
        let config = self.config.clone();
        let key = key.to_owned();
        std::thread::spawn(move || -> std::io::Result<()> {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(std::io::Error::other)?;
            rt.block_on(async move {
                let mut conn = RpcConn::connect(&config, true)
                    .await
                    .map_err(std::io::Error::other)?;
                conn.query(
                    "UPSERT type::record('_tk_host', $key) CONTENT { payload: $payload };",
                    json!({ "key": key, "payload": payload }),
                )
                .await
                .map_err(std::io::Error::other)?;
                Ok(())
            })
        })
        .join()
        .map_err(|_| std::io::Error::other("remote host blob persistence thread panicked"))?
    }
}
