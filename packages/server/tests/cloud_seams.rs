//! Integration tests for M2 cloud seams:
//! - Remote SurrealDB Earth write-through durability + rehydration (when SURREAL_URL is set)
//! - Cloud JWT authentication + audience isolation + /w/<workspaceId> path guard
//! - Brokered S3 upload, download, byte-range, and delete flow

use axum::{
    Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post, put},
};
use base64::Engine as _;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use serde::Serialize;
use server::data::{Database, Object, RemoteConfig, Storage, Table, Value};

fn json_resp(val: serde_json::Value) -> axum::response::Response {
    (
        StatusCode::OK,
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        val.to_string(),
    )
        .into_response()
}
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;

#[derive(Serialize)]
struct Claims<'a> {
    sub: &'a str,
    name: &'a str,
    role: &'a str,
    iss: &'a str,
    aud: &'a str,
    exp: usize,
}

#[tokio::test]
async fn cloud_jwt_and_storage_broker_end_to_end() {
    let _ = jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.install_default();

    // 1. Start mock Control Plane (JWKS + Storage Broker + presigned S3 object store)
    let seed: [u8; 32] = [42u8; 32];
    let signing = ed25519_dalek::SigningKey::from_bytes(&seed);
    let pub_b64 =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(signing.verifying_key().as_bytes());
    let mut pkcs8 = vec![
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04,
        0x20,
    ];
    pkcs8.extend_from_slice(&seed);
    let encoding_key = EncodingKey::from_ed_der(&pkcs8);

    let blobs: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
    let broker_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let broker_addr = broker_listener.local_addr().unwrap();
    let broker_base = format!("http://{broker_addr}");
    let jwks = serde_json::json!({
        "keys": [{
            "kty": "OKP",
            "crv": "Ed25519",
            "kid": "staging-1",
            "alg": "EdDSA",
            "use": "sig",
            "x": pub_b64,
        }]
    });

    let cp_router = Router::new()
        .route(
            "/.well-known/jwks.json",
            get({
                let jwks = jwks.clone();
                move || {
                    let jwks = jwks.clone();
                    async move { json_resp(jwks) }
                }
            }),
        )
        .route(
            "/internal/storage/presign-put",
            post({
                let base = broker_base.clone();
                move |headers: HeaderMap, body: String| {
                    let base = base.clone();
                    async move {
                        if headers.get("authorization").and_then(|v| v.to_str().ok())
                            != Some("Bearer broker-secret-ws-a")
                        {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                        let file_id = body["fileId"].as_str().unwrap();
                        json_resp(serde_json::json!({ "url": format!("{base}/s3/ws_a/{file_id}") }))
                    }
                }
            }),
        )
        .route(
            "/internal/storage/presign-get",
            post({
                let base = broker_base.clone();
                move |headers: HeaderMap, body: String| {
                    let base = base.clone();
                    async move {
                        if headers.get("authorization").and_then(|v| v.to_str().ok())
                            != Some("Bearer broker-secret-ws-a")
                        {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                        let file_id = body["fileId"].as_str().unwrap();
                        json_resp(serde_json::json!({ "url": format!("{base}/s3/ws_a/{file_id}") }))
                    }
                }
            }),
        )
        .route(
            "/internal/storage/confirm",
            post(|headers: HeaderMap, body: String| async move {
                if headers.get("authorization").and_then(|v| v.to_str().ok())
                    != Some("Bearer broker-secret-ws-a")
                {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                assert!(body["fileId"].as_str().is_some());
                json_resp(serde_json::json!({ "confirmed": true }))
            }),
        )
        .route(
            "/internal/storage/delete",
            post(
                |State(blobs): State<Arc<Mutex<HashMap<String, Vec<u8>>>>>,
                 headers: HeaderMap,
                 body: String| async move {
                    if headers.get("authorization").and_then(|v| v.to_str().ok())
                        != Some("Bearer broker-secret-ws-a")
                    {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                    let mut map = blobs.lock().unwrap();
                    let ids = body["fileIds"].as_array().cloned().unwrap_or_default();
                    for id in &ids {
                        if let Some(id) = id.as_str() {
                            map.remove(id);
                        }
                    }
                    json_resp(serde_json::json!({ "deleted": ids.len() }))
                },
            ),
        )
        .route(
            "/s3/ws_a/{id}",
            put(
                |State(blobs): State<Arc<Mutex<HashMap<String, Vec<u8>>>>>,
                 Path(id): Path<String>,
                 body: Bytes| async move {
                    blobs.lock().unwrap().insert(id, body.to_vec());
                    StatusCode::OK
                },
            )
            .get(
                |State(blobs): State<Arc<Mutex<HashMap<String, Vec<u8>>>>>,
                 Path(id): Path<String>,
                 headers: HeaderMap| async move {
                    let Some(bytes) = blobs.lock().unwrap().get(&id).cloned() else {
                        return StatusCode::NOT_FOUND.into_response();
                    };
                    if let Some(range) = headers.get("range").and_then(|v| v.to_str().ok())
                        && let Some(spec) = range.strip_prefix("bytes=")
                        && let Some((s, e)) = spec.split_once('-')
                    {
                        let start: usize = s.parse().unwrap_or(0);
                        let end: usize = e.parse().unwrap_or(bytes.len().saturating_sub(1));
                        let slice = bytes[start..=end.min(bytes.len() - 1)].to_vec();
                        return (StatusCode::PARTIAL_CONTENT, slice).into_response();
                    }
                    (StatusCode::OK, bytes).into_response()
                },
            ),
        )
        .with_state(blobs.clone());

    let cp_task = tokio::spawn(async move {
        axum::serve(broker_listener, cp_router).await.unwrap();
    });

    // Configure cloud env vars for this test process (safe in isolated integration test binary).
    unsafe {
        std::env::set_var(
            "TOKAMAQ_AUTH_JWKS_URL",
            format!("{broker_base}/.well-known/jwks.json"),
        );
        std::env::set_var("TOKAMAQ_AUTH_ISSUER", &broker_base);
        std::env::set_var("TOKAMAQ_AUTH_AUDIENCE", "workspace:ws_a");
        std::env::set_var("TOKAMAQ_WORKSPACE_ID", "ws_a");
        std::env::set_var(
            "TOKAMAQ_STORAGE_BROKER_URL",
            format!("{broker_base}/internal/storage"),
        );
        std::env::set_var("TOKAMAQ_STORAGE_BROKER_TOKEN", "broker-secret-ws-a");
    }

    // 2. Start tokamaq-server with an empty plugin folder + Cloud JWT + Brokered S3
    let plugin_dir = tempfile::tempdir().unwrap();
    let backend = server::Backend::start_shared_plugins(
        Storage::Memory,
        engine::PoolConfig::default(),
        plugin_dir.path(),
    )
    .await
    .unwrap();
    let srv_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let srv_addr = srv_listener.local_addr().unwrap();
    let srv_base = format!("http://{srv_addr}");
    let identities = Arc::new(server::identity::Identities::bootstrap(
        "bootstrap-owner-token-at-least-32-chars-long",
    ));
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let srv_handle = tokio::spawn({
        let s = backend.server().clone();
        async move {
            server::websocket::serve_with_identities(
                srv_listener,
                s,
                async move {
                    let _ = stop_rx.await;
                },
                None,
                None,
                identities,
            )
            .await
            .unwrap();
        }
    });

    let client = reqwest::Client::new();
    let mut header = Header::new(Algorithm::EdDSA);
    header.kid = Some("staging-1".into());
    let exp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as usize
        + 3600;

    let jwt_a = encode(
        &header,
        &Claims {
            sub: "user_kira",
            name: "Kira",
            role: "owner",
            iss: &broker_base,
            aud: "workspace:ws_a",
            exp,
        },
        &encoding_key,
    )
    .unwrap();
    let jwt_b = encode(
        &header,
        &Claims {
            sub: "user_other",
            name: "Other",
            role: "owner",
            iss: &broker_base,
            aud: "workspace:ws_b",
            exp,
        },
        &encoding_key,
    )
    .unwrap();

    // Valid JWT for ws_a works via /w/ws_a/account
    let resp = client
        .get(format!("{srv_base}/w/ws_a/account"))
        .bearer_auth(&jwt_a)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["name"], "Kira");
    assert_eq!(body["role"], "owner");

    // Cross-workspace path prefix /w/ws_b/* is rejected with 403
    let wrong_path = client
        .get(format!("{srv_base}/w/ws_b/account"))
        .bearer_auth(&jwt_a)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_path.status(), StatusCode::FORBIDDEN);

    // JWT minted for workspace:ws_b is rejected with 401
    let wrong_aud = client
        .get(format!("{srv_base}/w/ws_a/account"))
        .bearer_auth(&jwt_b)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_aud.status(), StatusCode::UNAUTHORIZED);

    // 3. Brokered S3 upload, download, range download, and delete
    let link = backend
        .server()
        .open_upload(server::storage::OpenUpload {
            plugin: "demo".into(),
            field: "attachment".into(),
            path: Some("hello.txt".into()),
            name: Some("hello.txt".into()),
            max_size: 1024,
            accept: vec!["text/plain".into()],
        })
        .await
        .unwrap();
    let payload = b"hello from brokered tigris s3!";
    let up = client
        .post(format!("{srv_base}/w/ws_a{}", link.url))
        .header("content-type", "text/plain")
        .body(payload.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(up.status(), StatusCode::OK);
    let uploaded: serde_json::Value = up.json().await.unwrap();
    let file_id = uploaded["id"].as_str().unwrap().to_owned();
    assert!(blobs.lock().unwrap().contains_key(&file_id));

    let dl = client
        .get(format!("{srv_base}/w/ws_a/storage/files/{file_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    assert_eq!(dl.bytes().await.unwrap().as_ref(), payload);

    let partial = client
        .get(format!("{srv_base}/w/ws_a/storage/files/{file_id}"))
        .header("range", "bytes=0-4")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.bytes().await.unwrap().as_ref(), b"hello");

    backend
        .server()
        .delete_storage_file(&file_id)
        .await
        .unwrap();
    assert!(!blobs.lock().unwrap().contains_key(&file_id));

    let _ = stop_tx.send(());
    srv_handle.await.unwrap();
    backend.close().await.unwrap();
    cp_task.abort();
}

#[tokio::test]
async fn remote_surrealdb_roundtrip_if_configured() {
    let Some(config) = RemoteConfig::from_env().unwrap() else {
        return;
    };
    let mut db1 = Database::open(Storage::Remote(config.clone()))
        .await
        .unwrap();
    let table = Table::new("poc_notes").unwrap();
    let mut tx = db1.begin().await.unwrap();
    let mut obj = Object::new();
    obj.insert("title", Value::String("persisted on earth".into()));
    let id = tx.insert(&table, obj).await.unwrap();
    tx.commit().await.unwrap();
    db1.close().await.unwrap();

    // Open a brand-new Database instance and verify hydration from SurrealDB Earth!
    let mut db2 = Database::open(Storage::Remote(config)).await.unwrap();
    let mut rx = db2.read_only().await.unwrap();
    let loaded = rx.get(&id).await.unwrap().expect("hydrated row from Earth");
    assert_eq!(
        loaded.fields.get("title"),
        Some(&Value::String("persisted on earth".into()))
    );
    rx.commit().await.unwrap();

    // Clean up test row
    let mut tx_del = db2.begin().await.unwrap();
    tx_del.delete(&id).await.unwrap();
    tx_del.commit().await.unwrap();
    db2.close().await.unwrap();
}
