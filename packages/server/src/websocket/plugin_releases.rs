use super::{Adapter, response::answer};
use crate::plugins::{
    Catalog,
    install::{Build, Change, Source},
    release::{self, Entry, Failure, Location, Release, UnpackBudget},
};
use axum::{
    Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, Query, State,
        rejection::{BytesRejection, QueryRejection},
    },
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokio::sync::OwnedMutexGuard;

pub(super) const AVAILABLE: &str = "/plugins/available";
pub(super) const INSTALL: &str = "/plugins/install";
pub(super) const REMOVE: &str = "/plugins/remove";
pub(super) const LOCAL: &str = "/plugins/local";
pub(super) const PROBLEMS: &str = "/plugins/problems";

pub(super) fn local_routes() -> Router<Adapter> {
    Router::new()
        .route(LOCAL, post(load_local))
        .route(PROBLEMS, post(report_problem))
        .layer(DefaultBodyLimit::max(128 * 1024))
}

pub(super) fn matches_local_path(path: Option<&str>) -> bool {
    matches!(path, Some(LOCAL | PROBLEMS))
}

#[derive(Deserialize)]
struct LocalInput {
    folder: std::path::PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ReportPhase {
    Build,
}

#[derive(Deserialize)]
struct ProblemInput {
    id: String,
    #[serde(rename = "phase")]
    _phase: ReportPhase,
    message: String,
}

async fn load_local(
    State(adapter): State<Adapter>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    respond(
        async {
            let input: LocalInput = parse(body)?;
            adapter
                .server
                .load_local_plugin(input.folder, edit_guard(&adapter)?)
                .await
        }
        .await,
    )
}

async fn report_problem(
    State(adapter): State<Adapter>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    respond(
        async {
            let input: ProblemInput = parse(body)?;
            validate_ids(std::slice::from_ref(&input.id))?;
            adapter
                .server
                .report_plugin_build_problem(input.id, input.message)
                .await
                .map_err(Failure::local)?;
            Ok(json!({}))
        }
        .await,
    )
}

const REMOVE_NOTE: &str = "Plugin table rows are kept.";

pub(super) fn routes() -> Router<Adapter> {
    Router::new()
        .route(AVAILABLE, get(available))
        .route(INSTALL, post(install))
        .route(REMOVE, post(remove))
}

pub(super) fn matches_path(path: Option<&str>) -> bool {
    matches!(path, Some(AVAILABLE | INSTALL | REMOVE))
}

async fn available(
    State(adapter): State<Adapter>,
    query: Result<Query<Location>, QueryRejection>,
) -> Response {
    let result = async {
        let Query(location) = query.map_err(|error| Failure::input(error.body_text()))?;
        let index = Release::new(&location)?.index().await?;
        let loaded = adapter
            .server
            .current_plugins()
            .await
            .map_err(Failure::local)?;
        let catalog = &loaded.catalog;
        let mut value = serde_json::to_value(&index).map_err(Failure::local)?;
        if let Some(entries) = value["plugins"].as_array_mut() {
            for (entry, plugin) in entries.iter_mut().zip(&index.plugins) {
                entry["installed"] = installed(catalog, &plugin.id).unwrap_or(Value::Null);
            }
        }
        Ok(value)
    }
    .await;
    respond(result)
}

fn installed(catalog: &Catalog, id: &str) -> Option<Value> {
    let artifact = catalog.plugins.get(id)?;
    let mut value = json!({"version": artifact.manifest.plugin.version});
    if let Some(source) = catalog.public_source(id) {
        value["source"] = source;
    }
    Some(value)
}

#[derive(Deserialize)]
struct InstallInput {
    #[serde(flatten)]
    location: Location,
    #[serde(default)]
    plugins: Vec<String>,
}

#[derive(Deserialize)]
struct RemoveInput {
    plugins: Vec<String>,
}

#[derive(Serialize)]
struct Outcome<'a> {
    id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'a str>,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'a str>,
}

async fn install(State(adapter): State<Adapter>, body: Result<Bytes, BytesRejection>) -> Response {
    match install_release(&adapter, body).await {
        Ok(response) => response,
        Err(error) => error_response(error.status, &error.reason),
    }
}

async fn install_release(
    adapter: &Adapter,
    body: Result<Bytes, BytesRejection>,
) -> Result<Response, Failure> {
    let input: InstallInput = parse(body)?;
    validate_ids(&input.plugins)?;
    let guard = adapter
        .server
        .prepare_plugin_edit(edit_guard(adapter)?)
        .await?;
    let release = Release::new(&input.location)?;
    let index = release.index().await?;
    let entries = index.select(&input.plugins)?;
    let loaded = adapter
        .server
        .current_plugins()
        .await
        .map_err(Failure::local)?;
    let mut unchanged = BTreeSet::new();
    for entry in &entries {
        if let Some(source) = loaded.catalog.sources.get(&entry.id)
            && source.repo.eq_ignore_ascii_case(&input.location.repo)
            && source.release == index.release
            && source.sha256 == entry.sha256
            && loaded.catalog.public_source(&entry.id).is_some()
            && source.matches_manifest(&loaded.catalog.plugins_folder.join(&entry.id))
        {
            unchanged.insert(entry.id.as_str());
        }
    }
    let result = stage_and_install(
        adapter,
        &release,
        &input.location,
        &index.release,
        &loaded.catalog.plugins_folder,
        entries
            .iter()
            .copied()
            .filter(|entry| !unchanged.contains(entry.id.as_str())),
        guard,
    )
    .await;
    let results: Vec<_> = entries
        .iter()
        .map(|entry| {
            let status = if unchanged.contains(entry.id.as_str()) {
                "unchanged"
            } else if result.is_ok() {
                "installed"
            } else {
                "failed"
            };
            Outcome {
                id: &entry.id,
                version: Some(&entry.version),
                status,
                reason: if status == "failed" {
                    result.as_ref().err().map(|error| error.reason.as_str())
                } else {
                    None
                },
            }
        })
        .collect();
    Ok(answer(
        status(&result),
        json!({"release": index.release, "results": results}),
    ))
}

async fn stage_and_install<'a>(
    adapter: &Adapter,
    release: &Release,
    location: &Location,
    tag: &str,
    root: &std::path::Path,
    entries: impl Iterator<Item = &'a Entry>,
    mut guard: OwnedMutexGuard<()>,
) -> Result<(), Failure> {
    let mut builds = BTreeMap::new();
    let mut budget = UnpackBudget::default();
    for entry in entries {
        let bytes = release.download(entry).await?;
        let root = root.to_owned();
        let unpack_entry = entry.clone();
        // Keep the edit lease while extraction finishes, even if the caller disconnects.
        let (unpacked, lease, spent) = tokio::task::spawn_blocking(move || {
            (
                unpack_entry.unpack(&bytes, &root, &mut budget),
                guard,
                budget,
            )
        })
        .await
        .map_err(Failure::local)?;
        guard = lease;
        budget = spent;
        let (stage, manifest_sha256) = unpacked?;
        let source = Source {
            repo: location.repo.clone(),
            release: tag.to_owned(),
            sha256: entry.sha256.clone(),
            manifest_sha256,
        };
        builds.insert(entry.id.clone(), Build { stage, source });
    }
    if builds.is_empty() {
        return Ok(());
    }
    adapter
        .server
        .change_plugins(Change::Install(builds), guard)
        .await
}

async fn remove(State(adapter): State<Adapter>, body: Result<Bytes, BytesRejection>) -> Response {
    match remove_plugins(&adapter, body).await {
        Ok(response) => response,
        Err(error) => error_response(error.status, &error.reason),
    }
}

async fn remove_plugins(
    adapter: &Adapter,
    body: Result<Bytes, BytesRejection>,
) -> Result<Response, Failure> {
    let input: RemoveInput = parse(body)?;
    if input.plugins.is_empty() {
        return Err(Failure::input("Provide at least one plugin ID to remove"));
    }
    validate_ids(&input.plugins)?;
    let guard = edit_guard(adapter)?;
    let ids: BTreeSet<_> = input.plugins.into_iter().collect();
    let result = async {
        let guard = adapter.server.prepare_plugin_edit(guard).await?;
        adapter
            .server
            .change_plugins(Change::Remove(ids.clone()), guard)
            .await
    }
    .await;
    let results: Vec<_> = ids
        .iter()
        .map(|id| Outcome {
            id,
            version: None,
            status: if result.is_ok() {
                "removed"
            } else {
                "failed"
            },
            reason: result.as_ref().err().map(|error| error.reason.as_str()),
        })
        .collect();
    Ok(answer(
        status(&result),
        json!({"results": results, "note": REMOVE_NOTE}),
    ))
}

fn validate_ids(ids: &[String]) -> Result<(), Failure> {
    for id in ids {
        if !release::valid_id(id) || release::built_in(id) {
            return Err(Failure::input(format!(
                "Invalid or built-in plugin ID: {id}"
            )));
        }
    }
    Ok(())
}

pub(super) fn edit_guard(adapter: &Adapter) -> Result<OwnedMutexGuard<()>, Failure> {
    adapter
        .plugin_edits
        .clone()
        .try_lock_owned()
        .map_err(|_| Failure::busy())
}

fn status(result: &Result<(), Failure>) -> StatusCode {
    result
        .as_ref()
        .err()
        .map_or(StatusCode::OK, |error| error.status)
}

fn parse<T: DeserializeOwned>(body: Result<Bytes, BytesRejection>) -> Result<T, Failure> {
    let body = body.map_err(|error| Failure {
        status: error.status(),
        reason: error.body_text(),
    })?;
    serde_json::from_slice(&body).map_err(|error| Failure::input(format!("Invalid JSON: {error}")))
}

fn respond(result: Result<Value, Failure>) -> Response {
    match result {
        Ok(value) => answer(StatusCode::OK, value),
        Err(error) => error_response(error.status, &error.reason),
    }
}

pub(super) fn error_response(status: StatusCode, reason: &str) -> Response {
    answer(status, json!({"error": reason}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Server,
        data::{Database, Storage},
        identity::Identities,
    };
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn concurrent_local_edit_returns_conflict() {
        let root = tempfile::tempdir().unwrap();
        let server = Arc::new(
            Server::load_plugins(
                Database::open(Storage::Memory).await.unwrap(),
                Arc::new(engine::Pool::new(engine::PoolConfig::default()).unwrap()),
                root.path(),
            )
            .await
            .unwrap(),
        );
        let adapter = Adapter {
            server: server.clone(),
            stopping: Default::default(),
            storage_uploads: Default::default(),
            connections: Arc::new(Semaphore::new(1)),
            snapshot_streams: Arc::new(Semaphore::new(1)),
            access: None,
            origins: Arc::default(),
            hosted: false,
            runner_control: None,
            plugin_edits: Arc::default(),
            identities: Arc::new(Identities::local(None)),
            cloud_auth: None,
            profile_updates: Arc::default(),
            member_edits: Arc::default(),
            credentials: Arc::default(),
            owner_setup: Arc::default(),
            sign_in_limit: Arc::default(),
            trusted_sign_in_proxies: Vec::new(),
        };
        let lease = edit_guard(&adapter).unwrap();
        let first = server.prepare_plugin_edit(lease).await.unwrap();
        let result = load_local(
            State(adapter),
            Ok(Bytes::from_static(br#"{"folder":"/unused"}"#)),
        )
        .await;
        assert_eq!(result.status(), StatusCode::CONFLICT);
        drop(first);
        server.close().await.unwrap();
    }
}
